/**
 * The harness's view of the model: a pass-through around the `StructuredCall` every flow already
 * takes, so a flow runs unchanged and never knows it is watched. Each call is labelled — the
 * flow's first call, a schema retry, a transient retry or the flow's own correction round — and
 * kept in memory with the setting sent, the model that answered, its time, its tokens and its
 * parsed answer.
 */
import { ModelStop, settingKey, type ModelUsage } from '../../src/ai/claude'
import {
  classifyFailure,
  type ClaudeSetting,
  type ModelResponse,
  type Part,
  type StructuredCall,
} from '../../src/ai/model'

export type CallRole = 'initial' | 'schema-retry' | 'transient-retry' | 'correction'
export type CallOutcome = 'ok' | 'schema-miss' | 'transient' | 'refused'

export interface CallRecord {
  role: CallRole
  outcome: CallOutcome
  /** `settingKey` of the setting sent, e.g. `claude-opus-5-5/high`. */
  setting: string
  /**
   * The model the API says produced the answer (`ModelResponse.model`): the refusal fallback's when
   * it served the call. `null` for a call that threw, which names no model.
   */
  model: string | null
  ms: number
  // Claude counts its thinking inside `output`; there is no separate thought count.
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  promptChars: number
  media: { image: number; pdf: number }
  raw: unknown
}

/**
 * A call the refusal fallback served: the model that answered is not the one the setting asked for.
 * Its usage covers only the fallback's attempt, priced here at the asked-for model's prices.
 */
export function servedByFallback(call: CallRecord): boolean {
  return call.model !== null && call.model !== call.setting.split('/')[0]
}

/**
 * The first line of `retryInstruction` in src/ai/model.ts, which a schema retry appends. Copied,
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

/** The response's own usage counts, as the adapter read them off the API's final message. */
export function usageOf(response: ModelResponse): ModelUsage {
  const { input, output, cacheRead, cacheWrite } = response.usage
  return { input, output, cacheRead, cacheWrite }
}

export interface Recorder {
  generate: StructuredCall
  calls(): CallRecord[]
}

/**
 * Wraps `inner`, and with `setting` sends that setting in place of the flow's own. A failed call
 * is recorded and its error rethrown unchanged, so the flow's retry policy runs as it would.
 * `raw` is the answer in the form `generateStructured` would return it — the schema's parsed
 * value — so a flow's result can be compared with the `raw` of its last `'ok'` call.
 */
export function recordingGenerate(
  inner: StructuredCall,
  opts: { setting?: ClaudeSetting; now?: () => number } = {},
): Recorder {
  const now = opts.now ?? Date.now
  const records: CallRecord[] = []
  const prompts: Part[][] = []
  const generate: StructuredCall = async (options) => {
    const request = opts.setting ? { ...options, setting: opts.setting } : options
    const prompt = request.parts
    const media = prompt.flatMap((p) => ('media' in p ? [p.media.contentType] : []))
    const sent = {
      role: classifyRole(prompt, prompts),
      setting: settingKey(request.setting),
      promptChars:
        (request.system ?? '').length + prompt.reduce((n, p) => n + ('text' in p ? p.text.length : 0), 0),
      media: {
        image: media.filter((t) => t.startsWith('image/')).length,
        pdf: media.filter((t) => t === 'application/pdf').length,
      },
    }
    prompts.push(prompt)
    const started = now()
    let response: ModelResponse
    try {
      response = await inner(request)
    } catch (cause) {
      const kind = classifyFailure(cause)
      records.push({
        ...sent,
        outcome: kind === 'schema' ? 'schema-miss' : kind,
        model: null,
        ms: now() - started,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        raw: undefined,
      })
      throw cause
    }
    const ms = now() - started
    const parsed = request.schema.safeParse(response.output)
    records.push({
      ...sent,
      outcome: parsed.success ? 'ok' : 'schema-miss',
      model: response.model,
      ms,
      ...usageOf(response),
      raw: parsed.success ? parsed.data : response.output,
    })
    return response
  }
  return { generate, calls: () => [...records] }
}

/**
 * Capture mode: a call that sends nothing. It stops as a refusal, which `classifyFailure` reads
 * as refused, so `generateStructured` throws a `FlowOutputError` at once: no retry, no pause, no
 * network.
 */
export function refusingGenerate(): StructuredCall {
  return async () => {
    throw new ModelStop('refusal')
  }
}
