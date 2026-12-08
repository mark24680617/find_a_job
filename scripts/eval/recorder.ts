/**
 * The harness's view of the model: a pass-through around the `GenerateCall` every flow already
 * takes, so a flow runs unchanged and never knows it is watched. Each call is labelled — the
 * flow's first call, a schema retry, a transient retry or the flow's own correction round — and
 * kept in memory with the level sent, its time, its tokens and its parsed answer.
 */
import { classifyFailure, type GenerateCall, type Part, type ThinkingLevel } from '../../src/ai/genkit'

export type CallRole = 'initial' | 'schema-retry' | 'transient-retry' | 'correction'
export type CallOutcome = 'ok' | 'schema-miss' | 'transient' | 'refused'

export interface CallRecord {
  role: CallRole
  outcome: CallOutcome
  level: string
  ms: number
  input: number
  output: number
  thought: number
  promptChars: number
  media: { image: number; pdf: number }
  structured: boolean
  raw: unknown
}

/**
 * The first line of `retryInstruction` in src/ai/genkit.ts, which a schema retry appends. Copied,
 * not imported: the test that labels a schema retry drives the real `generateStructured`, so a
 * change to that wording fails there rather than silently mislabelling calls.
 */
export const SCHEMA_RETRY_PREFIX = 'Your previous response did not fit the required output schema.'

const samePart = (a: Part, b: Part): boolean =>
  'text' in a
    ? 'text' in b && a.text === b.text
    : 'media' in b && a.media.url === b.media.url && a.media.contentType === b.media.contentType

const sameParts = (a: Part[], b: Part[]): boolean => a.length === b.length && a.every((p, i) => samePart(p, b[i]))

/** What a call is, read from its prompt against the prompts this recorder carried before it. */
export function classifyRole(prompt: Part[], earlier: Part[][]): CallRole {
  if (earlier.length === 0) return 'initial'
  if (sameParts(prompt, earlier[earlier.length - 1])) return 'transient-retry'
  const last = prompt[prompt.length - 1]
  if ('text' in last && last.text.startsWith(SCHEMA_RETRY_PREFIX)) return 'schema-retry'
  const first = earlier[0]
  if (prompt.length > first.length && sameParts(prompt.slice(0, first.length), first)) return 'correction'
  return 'initial'
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null

const count = (u: Record<string, unknown> | null, key: string): number =>
  typeof u?.[key] === 'number' ? (u[key] as number) : 0

/** The provider's own usage counts off `custom`, as scripts/measure-genkit.ts reads them; 0 when absent. */
export function usageOf(custom: unknown): { input: number; output: number; thought: number } {
  const meta = asRecord(asRecord(custom)?.usageMetadata)
  return {
    input: count(meta, 'promptTokenCount'),
    output: count(meta, 'candidatesTokenCount'),
    thought: count(meta, 'thoughtsTokenCount'),
  }
}

export interface Recorder {
  generate: GenerateCall
  calls(): CallRecord[]
}

/**
 * Wraps `inner`, and with `level` sends that thinking level in place of the flow's own. A failed
 * call is recorded and its error rethrown unchanged, so the flow's retry policy runs as it would.
 * `raw` is the answer in the form `generateStructured` would return it — the schema's parsed
 * value — so a flow's result can be compared with the `raw` of its last `'ok'` call.
 */
export function recordingGenerate(
  inner: GenerateCall,
  opts: { level?: ThinkingLevel; now?: () => number } = {},
): Recorder {
  const now = opts.now ?? Date.now
  const records: CallRecord[] = []
  const prompts: Part[][] = []
  const generate: GenerateCall = async (options) => {
    const request = opts.level
      ? {
          ...options,
          config: { ...options.config, thinkingConfig: { ...options.config?.thinkingConfig, thinkingLevel: opts.level } },
        }
      : options
    const prompt = request.prompt as Part[]
    const schema = request.output?.schema
    const media = prompt.flatMap((p) => ('media' in p ? [p.media.contentType] : []))
    const sent = {
      role: classifyRole(prompt, prompts),
      level: request.config?.thinkingConfig?.thinkingLevel,
      promptChars:
        ((request.system as string | undefined) ?? '').length +
        prompt.reduce((n, p) => n + ('text' in p ? p.text.length : 0), 0),
      media: {
        image: media.filter((t) => t.startsWith('image/')).length,
        pdf: media.filter((t) => t === 'application/pdf').length,
      },
      structured: schema !== undefined,
    }
    prompts.push(prompt)
    const started = now()
    let response: Awaited<ReturnType<GenerateCall>>
    try {
      response = await inner(request)
    } catch (cause) {
      const kind = classifyFailure(cause)
      records.push({
        ...sent,
        outcome: kind === 'schema' ? 'schema-miss' : kind,
        ms: now() - started,
        input: 0,
        output: 0,
        thought: 0,
        raw: undefined,
      })
      throw cause
    }
    const ms = now() - started
    const parsed = schema?.safeParse(response.output)
    records.push({
      ...sent,
      outcome: parsed?.success === false ? 'schema-miss' : 'ok',
      ms,
      ...usageOf(response.custom),
      raw: parsed === undefined ? response.text : parsed.success ? parsed.data : response.output,
    })
    return response
  }
  return { generate, calls: () => [...records] }
}

/**
 * Capture mode: a call that sends nothing. Its error is Genkit-shaped with no HTTP code, which
 * `classifyFailure` reads as refused, so `generateStructured` throws a `FlowOutputError` at once:
 * no retry, no pause, no network.
 */
export function refusingGenerate(): GenerateCall {
  return async () => {
    throw Object.assign(new Error('eval capture'), {
      status: 'FAILED_PRECONDITION',
      originalMessage: 'eval capture: no request is sent',
    })
  }
}
