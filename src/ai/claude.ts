/**
 * The Claude adapter: the one call site through which a structured model call reaches Anthropic,
 * so the request shape — model, effort, thinking, format, fallback — is decided in exactly one
 * place. Each flow names its own setting; nothing else is chosen per call.
 *
 * - The SDK's own retries are off (`maxRetries: 0`): the app retries at most once, by its own
 *   policy, and a second silent layer would double the attempts and the spend the eval counts.
 * - The refusal fallback is pinned per model by an explicit list (`FALLBACK_MODEL`), never
 *   `fallbacks: "default"`, whose routing Anthropic chooses and could take a call outside the
 *   models the app allows.
 * - The call streams because `MAX_TOKENS` is past what the SDK will send without streaming (it
 *   refuses a request it expects to outlast its ten-minute HTTP timeout); `finalMessage()` hands
 *   back the whole answer, so nothing here reads individual events.
 *
 * Importing this module reads no environment variable and builds no client. `callClaude` reads
 * ANTHROPIC_API_KEY on its first call and builds the client from that key and the public host,
 * so no auth token, profile, credential chain or ANTHROPIC_BASE_URL can stand in for them, with
 * the SDK's logging off, its OpenTelemetry spans off and no webhook key (the app takes no
 * webhooks), so ANTHROPIC_LOG, the ANTHROPIC_OPEN_TELEMETRY variables and
 * ANTHROPIC_WEBHOOK_SIGNING_KEY are never read. The SDK still reads one variable whatever it is
 * given: ANTHROPIC_CUSTOM_HEADERS, whose headers would go on every request after the key's own and
 * could send it under another key or organization: `callClaude` refuses while it is set.
 */
import Anthropic from '@anthropic-ai/sdk'
import type { BetaContentBlockParam, BetaMessageStreamParams } from '@anthropic-ai/sdk/resources/beta/messages'
import { transformJSONSchema } from '@anthropic-ai/sdk/lib/transform-json-schema'
import type { z } from 'genkit'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { Part } from './parts'

export type ClaudeModel = 'claude-opus-5-5' | 'claude-sonnet-5-5'
export type Effort = 'medium' | 'high' | 'xhigh'

/** The model and effort a flow runs at. The types admit only the settings the app allows. */
export interface ClaudeSetting {
  readonly model: ClaudeModel
  readonly effort: Effort
}

/**
 * Where a refused call is retried, by the API inside the same call. Each model accepts only its
 * own list of fallbacks (GET /v1/models/{id}, 2026-12-07): Opus 5.5 takes Opus 4.8 or Opus 5,
 * Sonnet 5.5 only Sonnet 5, and a fallback outside that list makes the request invalid.
 */
export const FALLBACK_MODEL: Record<ClaudeModel, string> = {
  'claude-opus-5-5': 'claude-opus-4-8',
  'claude-sonnet-5-5': 'claude-sonnet-5',
}
export const FALLBACK_BETA = 'server-side-fallback-2026-07-01'
/** Room for adaptive thinking and the answer together, so neither is cut off. */
export const MAX_TOKENS = 64_000

export interface ModelRequest {
  system?: string
  parts: Part[]
  schema: z.ZodTypeAny
  setting: ClaudeSetting
}

export interface ModelUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export interface ModelResponse {
  /** The parsed JSON answer, not yet validated against the request's schema. */
  output: unknown
  /** The model that served the answer: the fallback's id when the fallback ran. */
  model: string
  usage: ModelUsage
}

export type StructuredCall = (req: ModelRequest) => Promise<ModelResponse>

/**
 * The call ended without a usable answer: refused (after the fallback too), or cut off at
 * `MAX_TOKENS` before the JSON closed. The stop reason is the whole message — the answer's text
 * is never put in one.
 */
export class ModelStop extends Error {
  readonly stopReason: 'refusal' | 'max_tokens'

  constructor(stopReason: 'refusal' | 'max_tokens') {
    super(`model stopped: ${stopReason}`)
    this.name = 'ModelStop'
    this.stopReason = stopReason
  }
}

/**
 * The call was refused here, before any request was sent, so nothing was billed: no key,
 * ANTHROPIC_CUSTOM_HEADERS set, media Claude does not read, or a schema it cannot express. Named,
 * as `ModelStop` is, so the eval's spend stop can tell it from a failure that reached the network.
 */
export class NotSent extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotSent'
  }
}

/** A setting as one string, for records and logs: `claude-opus-5-5/high`. */
export function settingKey(s: ClaudeSetting): string {
  return `${s.model}/${s.effort}`
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null

/**
 * Throws at the first open object node: `additionalProperties` of `true` (a `.passthrough()`) or a
 * schema (a `z.record`, a catchall). Claude's structured output requires every object closed, and
 * closing one of those would tell the model no key it was meant to add is allowed. An ordinary
 * `z.object` converts to `false` and passes.
 */
function assertNoOpenKeys(node: unknown, path: string): void {
  if (Array.isArray(node)) {
    for (const n of node) assertNoOpenKeys(n, path)
    return
  }
  if (!isRecord(node)) return
  if (node.type === 'object' && (node.additionalProperties === true || isRecord(node.additionalProperties))) {
    throw new NotSent(`open-keyed object at ${path || '(root)'}: Claude structured output cannot express it`)
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && isRecord(value)) {
      for (const [name, sub] of Object.entries(value)) assertNoOpenKeys(sub, path ? `${path}.${name}` : name)
    } else if (key === 'items') {
      assertNoOpenKeys(value, `${path}[]`)
    } else {
      assertNoOpenKeys(value, path)
    }
  }
}

/**
 * The JSON Schema Claude is constrained to, from a flow's zod schema: the same converter Genkit
 * uses, called directly with `$refStrategy: 'none'`, checked for open-keyed objects, then the
 * SDK's transform, which closes every object and moves the keywords Claude does not support —
 * length, range and pattern limits among them — into the description. Those limits still hold:
 * the caller re-validates the answer against the zod schema.
 *
 * The converter is called directly, not through Genkit's `toJsonSchema`, for `$refStrategy:
 * 'none'`: by default a sub-schema used twice becomes a pointer to its first place
 * (`#/properties/...`), and the API refuses any reference outside `$defs` with a 400. Genkit's
 * wrapper has no option for it, and it caches the objects it returns, so they are not rewritten.
 */
export function toClaudeSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const json = zodToJsonSchema(schema, { $refStrategy: 'none' })
  assertNoOpenKeys(json, '')
  return transformJSONSchema(json)
}

// Anchored and free of nested repetition, so it runs in linear time on a data URL of any size.
const DATA_URL_HEAD = /^data:([^;,]+);base64,/

/**
 * A prompt part as a content block. Media must be a base64 data URL of a type Claude reads: a
 * PDF goes as a document, PNG, JPEG or WebP as an image. Anything else is refused here, before a
 * call is made, rather than sent and refused (and billed) by the API.
 */
function toBlock(part: Part): BetaContentBlockParam {
  if ('text' in part) return { type: 'text', text: part.text }
  const head = DATA_URL_HEAD.exec(part.media.url)
  if (!head) throw new NotSent('unsupported media: not a base64 data URL')
  const mime = head[1]
  const data = part.media.url.slice(head[0].length)
  if (mime === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: mime, data } }
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') {
    return { type: 'image', source: { type: 'base64', media_type: mime, data } }
  }
  throw new NotSent(`unsupported media: ${mime}`)
}

/**
 * The params for `client.beta.messages.stream`, built without I/O. Adaptive thinking is sent
 * explicitly — Opus 5.5 has no other mode, and it keeps the fallback thinking too — and so is the
 * effort, since Opus 5.5's default (`medium`) is not every flow's. No sampling parameter, budget,
 * tool or prefill: the 5.5 models reject them, and the format alone shapes the answer.
 */
export function buildParams(req: ModelRequest): BetaMessageStreamParams {
  return {
    model: req.setting.model,
    max_tokens: MAX_TOKENS,
    ...(req.system === undefined ? {} : { system: req.system }),
    messages: [{ role: 'user', content: req.parts.map(toBlock) }],
    thinking: { type: 'adaptive' },
    output_config: {
      effort: req.setting.effort,
      format: { type: 'json_schema', schema: toClaudeSchema(req.schema) },
    },
    betas: [FALLBACK_BETA],
    fallbacks: [{ model: FALLBACK_MODEL[req.setting.model] }],
  }
}

/**
 * One streamed call through `client`. A refusal (one the fallback did not rescue) or a cut-off
 * answer throws `ModelStop`; an answer that is not JSON throws the parser's `SyntaxError`; an
 * HTTP or connection failure throws the SDK's error, with its `status` when there was one.
 * The answer is every text block joined: after a mid-answer refusal the fallback model continues
 * the refused model's partial text, so the JSON runs across the hop.
 */
export function makeCallClaude(client: Anthropic): StructuredCall {
  return async (req) => {
    const message = await client.beta.messages.stream(buildParams(req)).finalMessage()
    if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
      throw new ModelStop(message.stop_reason)
    }
    const text = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')
    const { usage } = message
    return {
      output: JSON.parse(text) as unknown,
      model: message.model,
      usage: {
        input: usage.input_tokens ?? 0,
        output: usage.output_tokens ?? 0,
        cacheRead: usage.cache_read_input_tokens ?? 0,
        cacheWrite: usage.cache_creation_input_tokens ?? 0,
      },
    }
  }
}

let shared: StructuredCall | undefined

/**
 * The app's call. Its client is built on first use, so importing this file opens nothing, and
 * only from ANTHROPIC_API_KEY: without one, or with ANTHROPIC_CUSTOM_HEADERS set, the call is
 * refused here and no client is built. The refusal never reads the headers' value into its message.
 */
export const callClaude: StructuredCall = async (req) => {
  if (!shared) {
    const apiKey = process.env.ANTHROPIC_API_KEY
    if (!apiKey) throw new NotSent('ANTHROPIC_API_KEY is not set')
    if (process.env.ANTHROPIC_CUSTOM_HEADERS) throw new NotSent('ANTHROPIC_CUSTOM_HEADERS is set: refused')
    shared = makeCallClaude(
      new Anthropic({
        apiKey,
        baseURL: 'https://api.anthropic.com',
        maxRetries: 0,
        logLevel: 'off',
        openTelemetry: false,
        webhookKey: null,
      }),
    )
  }
  return shared(req)
}
