/**
 * The single Genkit entry point. Every flow reaches the model through `generateStructured`, or
 * `generateGrounded` for the one call that may search the web — there is no other call site, so
 * the model and the request shape are decided in exactly one place. The thinking level is not:
 * each flow states its own.
 *
 * Nothing here touches the network at import time: `googleAI()` only registers the
 * plugin, and the API key is read from GEMINI_API_KEY when a call is actually made.
 */
import { genkit, type GenerateOptions, type z } from 'genkit'
import { googleAI } from '@genkit-ai/google-genai'

const ai = genkit({ plugins: [googleAI()] })

/** Exported so a record that names its model cannot drift from the model every call uses. */
export const GEMINI_MODEL = 'gemini-4-hydrogen'

// Passed explicitly on every request so the request object fully describes the call.
const model = googleAI.model(GEMINI_MODEL)

/** A prompt fragment. Media is inlined as a data URL: `data:<mime>;base64,<data>`. */
export type Part = { text: string } | { media: { url: string; contentType: string } }

/**
 * How much the model may think — a relative allowance, not a token count. It is the only thinking
 * knob sent: a request carrying both a numeric budget and a level is a 400. `MINIMAL` is left out
 * because this model rejects it, and its `xhigh` because the app does not use it. Measured in
 * docs/notes/deps.md.
 */
export type ThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH'

export interface GenerateStructuredOptions<T> {
  parts: Part[]
  schema: z.ZodType<T>
  /** Required, with no default: every flow states the level it needs. */
  thinkingLevel: ThinkingLevel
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

/** The Genkit call, injectable so tests can exercise this file without an API key. */
export type GenerateCall = (
  options: GenerateOptions,
) => Promise<{ output: unknown; text?: string; custom?: unknown }>

/**
 * The one instance, exported only so a caller that needs to see how often the model was really
 * reached — the smoke counts a draft's calls — wraps this rather than standing up a client of its
 * own, which would quietly miss any plugin option added above.
 */
export const callGenkit: GenerateCall = (options) => ai.generate(options)

const retryInstruction = (error: string) =>
  [
    'Your previous response did not fit the required output schema.',
    `The validator reported: ${error}`,
    'Answer again. Return only JSON matching the schema — do not explain the failure.',
  ].join('\n')

export type FailureKind = 'schema' | 'transient' | 'refused'

/** The HTTP code in the plugin's `originalMessage`: `Error fetching from <url>: [<code> …`. */
const HTTP_CODE = /^Error fetching from \S+: \[(\d{3})\b/

/**
 * Which kind of failure a call's error is. Read from its fields, never `instanceof`: Genkit ships
 * CJS and ESM builds side by side, so a `GenkitError` may not be the class this file imports.
 * The plugin's HTTP errors carry their code in `originalMessage` (and the body in `detail`), not
 * in `status` or `code`: `status` maps every code it does not know to `UNKNOWN`, and `code` maps
 * that to 500, so neither can tell a 403 from a 502.
 */
export function classifyFailure(cause: unknown): FailureKind {
  if (typeof cause !== 'object' || cause === null) return 'transient'
  const { status, originalMessage, detail, name, message } = cause as {
    status?: unknown
    originalMessage?: unknown
    detail?: unknown
    name?: unknown
    message?: unknown
  }
  // Genkit's JSON extraction of a malformed answer throws its JSON5 parser's plain SyntaxError. A
  // native one without that prefix — a truncated HTTP body failing `response.json()` — is not.
  if (name === 'SyntaxError' && typeof message === 'string' && message.startsWith('JSON5:')) return 'schema'
  // Not GenkitError-shaped: the plugin's own "Failed to fetch", a reset, an abort.
  if (typeof status !== 'string' || typeof originalMessage !== 'string') return 'transient'
  const code = HTTP_CODE.exec(originalMessage)?.[1]
  if (code) return Number(code) >= 500 && Number(code) <= 599 ? 'transient' : 'refused'
  // Genkit's own schema check carries `detail.errors`; an empty or blocked answer, `detail.response`.
  const isObject = typeof detail === 'object' && detail !== null
  if (isObject && (Array.isArray((detail as { errors?: unknown }).errors) || 'response' in detail)) return 'schema'
  return 'refused'
}

export function retryDelayMs(random: () => number = Math.random): number {
  return 1000 + Math.floor(random() * 2001)
}

const pauseBeforeRetry = () => new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs()))

/**
 * A refused or transient failure as a message names it: by its HTTP code, else by Genkit's own
 * status, else as no response — meaning no usable one: a failure that is not Genkit-shaped is
 * called that even when a response came, such as a truncated body whose `response.json()` threw
 * a native `SyntaxError`. Never by its text. Many routes return the message in a 422 body,
 * and a provider's text can carry secrets: Gemini's 403 CONSUMER_SUSPENDED repeats the API key
 * and the project number. The text stays on the `cause`.
 */
function failureLabel(cause: unknown): string {
  const { status, originalMessage } = (typeof cause === 'object' && cause !== null ? cause : {}) as {
    status?: unknown
    originalMessage?: unknown
  }
  if (typeof status !== 'string' || typeof originalMessage !== 'string') return 'no response'
  const code = HTTP_CODE.exec(originalMessage)?.[1]
  return code ? `HTTP ${code}` : status
}

type Attempt<T> = { data: T } | { error: string; cause: unknown; kind: FailureKind }

/**
 * Generates a value of the schema's type. Genkit constrains the model to the schema and
 * we re-validate the result ourselves, so the returned value is `T` or nothing at all.
 *
 * A failed call is retried at most once, and only when a retry can help (`classifyFailure`).
 * A schema miss — ours, Genkit's, an answer its JSON5 parser could not read, or an empty or
 * blocked answer — is retried at once with the validation error carried back into the prompt,
 * since a model told how it missed usually hits. A 5xx, or any error that is not Genkit-shaped
 * (a request that never got an answer, a truncated body), is sent again unchanged after a pause
 * of one to three seconds (`pause`, injectable so tests need not wait). A 4xx, or a refusal
 * Genkit makes itself, is thrown at once as a `FlowOutputError` whose cause is the original
 * error: the same request would be refused again. A second failure of any kind is a real
 * failure — retrying further would just burn quota. A refused or transient failure's message
 * names only its HTTP code or status (`failureLabel`); a schema miss's names the validator's.
 */
export async function generateStructured<T>(
  opts: GenerateStructuredOptions<T>,
  generate: GenerateCall = callGenkit,
  pause: () => Promise<void> = pauseBeforeRetry,
): Promise<T> {
  const attempt = async (parts: Part[]): Promise<Attempt<T>> => {
    let output: unknown
    try {
      const response = await generate({
        model,
        system: opts.system,
        prompt: parts,
        output: { schema: opts.schema },
        // No sampling parameter: Gemini 4 Hydrogen ignores an in-range temperature, top_p or top_k
        // and answers an out-of-range one with a 400 (docs/notes/deps.md).
        config: { thinkingConfig: { thinkingLevel: opts.thinkingLevel } },
      })
      output = response.output
    } catch (cause) {
      // Genkit's own schema check, an HTTP error, or no answer at all: the kind decides whether
      // and how the call is retried, and the message is what a schema retry shows the model.
      const message = cause instanceof Error ? cause.message || cause.constructor.name : String(cause)
      return { error: message, cause, kind: classifyFailure(cause) }
    }
    // Genkit returns null rather than throwing when a response carries no output.
    const parsed = opts.schema.safeParse(output)
    if (parsed.success) return { data: parsed.data }
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
    return { error: issues, cause: parsed.error, kind: 'schema' }
  }

  const first = await attempt(opts.parts)
  if ('data' in first) return first.data

  if (first.kind === 'refused') {
    throw new FlowOutputError(`generateStructured was refused (${failureLabel(first.cause)})`, { cause: first.cause })
  }
  if (first.kind === 'transient') await pause()
  const second = await attempt(
    first.kind === 'schema' ? [...opts.parts, { text: retryInstruction(first.error) }] : opts.parts,
  )
  if ('data' in second) return second.data

  // Deliberately generic: this also fires for a transport failure the retry swallowed,
  // and `cause` is the real error either way. Only a schema miss's text is shown.
  const reason = second.kind === 'schema' ? `: ${second.error}` : ` (${failureLabel(second.cause)})`
  throw new FlowOutputError(`generateStructured failed after one retry${reason}`, {
    cause: second.cause,
  })
}

export interface GenerateGroundedOptions {
  parts: Part[]
  system?: string
  thinkingLevel: ThinkingLevel
}

export interface GroundedResult {
  text: string
  /**
   * The pages Google grounded the answer on — through its redirect, resolved by the caller.
   * A chunk with an empty uri is a placeholder that holds the index: supports cite chunks by
   * position, so one we cannot read still occupies its slot. Consumers skip an empty uri.
   */
  chunks: { title: string; uri: string }[]
  /** Which sentences of the text rest on which chunks. */
  supports: { text: string; chunkIndices: number[] }[]
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null

/**
 * The one call that may read the web: Gemini's built-in Google Search, and no output
 * schema — grounding and JSON mode do not combine reliably, so the caller parses lines. The
 * sources come out of the response's metadata, never its prose; a model that writes a URL
 * into its text has written nothing this product will show. Errors propagate: whether a
 * refused search is fatal is the caller's call, and here it is not.
 */
export async function generateGrounded(
  opts: GenerateGroundedOptions,
  generate: GenerateCall = callGenkit,
): Promise<GroundedResult> {
  const response = await generate({
    model,
    system: opts.system,
    prompt: opts.parts,
    // The thinking level and the tool; as in generateStructured, no sampling parameter.
    config: {
      thinkingConfig: { thinkingLevel: opts.thinkingLevel },
      tools: [{ googleSearch: {} }],
    },
  })
  const candidates = asRecord(response.custom)?.candidates
  const meta = Array.isArray(candidates) ? asRecord(asRecord(candidates[0])?.groundingMetadata) : null
  const chunks: GroundedResult['chunks'] = []
  const rawChunks = meta?.groundingChunks
  if (Array.isArray(rawChunks)) {
    for (const c of rawChunks) {
      const web = asRecord(asRecord(c)?.web)
      // Every raw chunk gets an entry, readable or not: a support names its sources by index
      // into this list, and skipping one would shift every later index onto the wrong page.
      chunks.push(
        web && typeof web.uri === 'string'
          ? { uri: web.uri, title: typeof web.title === 'string' ? web.title : '' }
          : { uri: '', title: '' },
      )
    }
  }
  const supports: GroundedResult['supports'] = []
  const rawSupports = meta?.groundingSupports
  if (Array.isArray(rawSupports)) {
    for (const s of rawSupports) {
      const rec = asRecord(s)
      const segment = asRecord(rec?.segment)
      const indices = rec?.groundingChunkIndices
      if (segment && typeof segment.text === 'string' && Array.isArray(indices)) {
        supports.push({ text: segment.text, chunkIndices: indices.filter((i): i is number => typeof i === 'number') })
      }
    }
  }
  return { text: response.text ?? '', chunks, supports }
}
