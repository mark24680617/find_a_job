/**
 * The app's structured model call: `generateStructured`, with its one-retry policy, over the
 * Claude adapter in ./claude. It is the one place that decides what is retried, how, and what a
 * failure may say. Each flow names its own setting.
 *
 * Importing this module reads no environment variable and builds no client: `callClaude` does
 * that on its first call.
 */
import type Anthropic from '@anthropic-ai/sdk'
import type { z } from 'genkit'
import { callClaude, type ClaudeSetting, type StructuredCall } from './claude'
import type { Part } from './parts'

export type { Part } from './parts'
export type { ClaudeSetting, ClaudeModel, Effort, StructuredCall, ModelRequest, ModelResponse } from './claude'

export interface GenerateStructuredOptions<T> {
  parts: Part[]
  schema: z.ZodType<T>
  /** Required, with no default: every flow states the model and effort it runs at. */
  setting: ClaudeSetting
  system?: string
}

/**
 * Thrown when the model could not produce output matching the schema, twice — or when the call
 * failed in a way a retry cannot help or twice in a row (`generateStructured`). The original
 * error is the `cause`.
 */
export class FlowOutputError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'FlowOutputError'
  }
}

// The first line is what scripts/eval/recorder.ts's SCHEMA_RETRY_PREFIX matches to label a
// schema retry, so it does not change.
const retryInstruction = (error: string) =>
  [
    'Your previous response did not fit the required output schema.',
    `The validator reported: ${error}`,
    'Answer again. Return only JSON matching the schema — do not explain the failure.',
  ].join('\n')

export type FailureKind = 'schema' | 'transient' | 'refused'

/**
 * Every error type the installed SDK knows, and its kind when it arrives with no HTTP status —
 * as an `error` event partway through a stream does, where `type` is the only field naming the
 * kind. Keyed by the SDK's own `ErrorType`, so an SDK that adds or drops a type fails to compile
 * here until it is given a kind. A type in this table is also the only provider-sent text a
 * message may carry: it is checked against these keys, never echoed as received.
 */
const STREAM_ERROR_KIND: Record<Anthropic.ErrorType, FailureKind> = {
  overloaded_error: 'transient',
  api_error: 'transient',
  rate_limit_error: 'transient',
  // A 504's type over HTTP, where its status already makes it transient; read here when it comes
  // partway through a stream. Not every timeout is transient: an HTTP 408 is refused, as any 4xx
  // but 429 is.
  timeout_error: 'transient',
  invalid_request_error: 'refused',
  authentication_error: 'refused',
  billing_error: 'refused',
  permission_error: 'refused',
  not_found_error: 'refused',
  memory_precondition_failed_error: 'refused',
  memory_path_conflict_error: 'refused',
  conflict_error: 'refused',
}

const isKnownType = (type: unknown): type is Anthropic.ErrorType =>
  typeof type === 'string' && Object.hasOwn(STREAM_ERROR_KIND, type)

/** The fields a failure is read by. Any of them may be missing, or not what its name suggests. */
const fieldsOf = (cause: unknown) =>
  (typeof cause === 'object' && cause !== null ? cause : {}) as {
    name?: unknown
    stopReason?: unknown
    status?: unknown
    type?: unknown
    issues?: unknown
  }

/**
 * Which kind of failure a call's error is. Read from its fields, never `instanceof`: the SDK
 * ships CJS and ESM builds side by side, so its error may not be the class this file would
 * import, and a test or the eval's recorder may stand in for the SDK altogether.
 *
 * - schema: a zod miss, an answer that is not JSON (the adapter's `JSON.parse`), or an answer cut
 *   off at the token limit before it closed.
 * - refused: a refusal the fallback model did not rescue, any 4xx but 429, or a call the adapter
 *   would not send (`NotSent`: no key, media Claude does not read, a schema it cannot express) —
 *   the same request would be refused again.
 * - transient: a 429 or any 5xx (529 is overloaded), and anything else that carries no status at
 *   all: a connection failure, a timeout, a reset.
 *
 * An API error with no status — an `error` event partway through a stream — is read by its
 * `type` instead (`STREAM_ERROR_KIND`); a type the SDK does not know is refused.
 */
export function classifyFailure(cause: unknown): FailureKind {
  const { name, stopReason, status, type } = fieldsOf(cause)
  if (name === 'ZodError' || name === 'SyntaxError') return 'schema'
  if (name === 'ModelStop' && stopReason === 'max_tokens') return 'schema'
  if (name === 'ModelStop' && stopReason === 'refusal') return 'refused'
  if (name === 'NotSent') return 'refused'
  if (typeof status === 'number') {
    if (status === 429 || (status >= 500 && status <= 599)) return 'transient'
    if (status >= 400 && status <= 499) return 'refused'
    return 'transient'
  }
  if (typeof type === 'string') return isKnownType(type) ? STREAM_ERROR_KIND[type] : 'refused'
  return 'transient'
}

export function retryDelayMs(random: () => number = Math.random): number {
  return 1000 + Math.floor(random() * 2001)
}

const pauseBeforeRetry = () => new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs()))

/**
 * A refused or transient failure as a message names it: by its HTTP code, else by its stop
 * reason, else as not sent (the adapter's `NotSent`), else by an error type the SDK knows, else as
 * no response. Never by its text: the SDK puts the provider's error body in its error's message,
 * a `NotSent`'s names a media type the request carried, and a message can travel as far as a
 * route's 422 body. The text stays on the `cause`.
 */
function failureLabel(cause: unknown): string {
  const { name, stopReason, status, type } = fieldsOf(cause)
  if (typeof status === 'number') return `HTTP ${status}`
  if (name === 'ModelStop' && (stopReason === 'refusal' || stopReason === 'max_tokens')) return stopReason
  if (name === 'NotSent') return 'not sent'
  if (isKnownType(type)) return type
  return 'no response'
}

type Issue = { path: (string | number)[]; message: string; code: string }

/** The validator's account of a miss, which the model is shown on the retry: each path and zod's message. */
const describeIssues = (issues: readonly Issue[]) => issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')

/**
 * The same miss as a message names it: each path and zod's issue code, never zod's message, which
 * can quote the answer (an enum miss names the value received).
 */
const nameIssues = (issues: readonly Issue[]) => issues.map((i) => `${i.path.join('.')}: ${i.code}`).join('; ')

/**
 * A schema failure as a message names it. Never by the error's own message: a `SyntaxError` from
 * `JSON.parse` quotes the start of the model's answer.
 */
function schemaMiss(cause: unknown): string {
  const { name, issues } = fieldsOf(cause)
  if (name === 'ModelStop') return 'model stopped: max_tokens'
  if (name === 'ZodError' && Array.isArray(issues)) return nameIssues(issues as Issue[])
  return 'the answer was not valid JSON'
}

/** A schema failure as the retry tells the model of it: a zod miss with zod's messages, any other as a message names it. */
function retryAdvice(cause: unknown): string {
  const { name, issues } = fieldsOf(cause)
  return name === 'ZodError' && Array.isArray(issues) ? describeIssues(issues as Issue[]) : schemaMiss(cause)
}

/** A failed attempt carries what may be said about it — never the error's own text — and the error. */
type Attempt<T> = { data: T } | { kind: FailureKind; reason: string; cause: unknown }

/**
 * Generates a value of the schema's type. The adapter constrains the model to the schema and
 * we re-validate the result ourselves, so the returned value is `T` or nothing at all.
 *
 * A failed call is retried at most once, and only when a retry can help (`classifyFailure`).
 * A schema miss — ours, an answer that is not JSON, or one cut off at the token limit — is
 * retried at once with the miss carried back into the prompt, since a model told how it missed
 * usually hits. A 429, a 5xx, or a failure with no status (a request that never got an answer)
 * is sent again unchanged after a pause of one to three seconds (`pause`, injectable so tests
 * need not wait). Any other 4xx, a refusal the fallback model did not rescue, or a call the
 * adapter would not send (`NotSent`) is thrown at once as a `FlowOutputError` whose cause is the
 * original error: the same request would be refused again. A second failure of any kind is a real
 * failure — retrying further would just burn quota. A refused or transient failure's message names
 * only its HTTP code, stop reason or error type, or that it was not sent (`failureLabel`); a schema
 * miss's names each issue's path and zod code (`schemaMiss`), while the retry shows the model zod's
 * own account of it.
 */
export async function generateStructured<T>(
  opts: GenerateStructuredOptions<T>,
  generate: StructuredCall = callClaude,
  pause: () => Promise<void> = pauseBeforeRetry,
): Promise<T> {
  const attempt = async (parts: Part[]): Promise<Attempt<T>> => {
    let output: unknown
    try {
      const response = await generate({ system: opts.system, parts, schema: opts.schema, setting: opts.setting })
      output = response.output
    } catch (cause) {
      // The kind decides whether and how the call is retried; the reason is all a message says.
      const kind = classifyFailure(cause)
      return { kind, cause, reason: kind === 'schema' ? schemaMiss(cause) : failureLabel(cause) }
    }
    const parsed = opts.schema.safeParse(output)
    if (parsed.success) return { data: parsed.data }
    return { kind: 'schema', cause: parsed.error, reason: nameIssues(parsed.error.issues) }
  }

  const first = await attempt(opts.parts)
  if ('data' in first) return first.data

  if (first.kind === 'refused') {
    throw new FlowOutputError(`generateStructured was refused (${first.reason})`, { cause: first.cause })
  }
  if (first.kind === 'transient') await pause()
  const second = await attempt(
    first.kind === 'schema' ? [...opts.parts, { text: retryInstruction(retryAdvice(first.cause)) }] : opts.parts,
  )
  if ('data' in second) return second.data

  // Deliberately generic: this also fires for a transport failure the retry swallowed, and
  // `cause` is the real error either way.
  const reason = second.kind === 'schema' ? `: ${second.reason}` : ` (${second.reason})`
  throw new FlowOutputError(`generateStructured failed after one retry${reason}`, { cause: second.cause })
}
