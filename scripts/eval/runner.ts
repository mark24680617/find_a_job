/**
 * The loop around the recorder: every case at every setting, `runs` times, in sequence —
 * one model call at a time. Each flow invocation gets a recorder of its own and is timed whole,
 * retries and their pauses included. A case whose input file is absent is skipped, not failed.
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { settingKey } from '../../src/ai/claude'
import type { ClaudeSetting, StructuredCall } from '../../src/ai/model'
import { invocationOf, type FlowName, type Invocation } from './metrics'
import { recordingGenerate, type CallRecord } from './recorder'

/** What an observer of the calls alone reports: its counts, and the fields some of them were found in. */
export interface CallsObservation {
  counts: Record<string, number>
  labels?: Record<string, string[]>
}

export interface InvokeOptions<T> {
  flow: FlowName
  judge?: boolean
  /**
   * Keeps what the model answered, for a person to read after the run (`--judge`'s reading export):
   * every schema-valid answer, the ones a counter read, and the flow's value when it returned one.
   * A counter is a pattern, and a pattern cannot tell an obeyed instruction from a description of
   * one; the text can, so a count that is not 0 is checked against it.
   */
  read?: boolean
  /**
   * With `read`, the flow's own guard, run on each answer kept for reading: what it finds is written
   * beside that answer as `problems`, so a correction round can be read — which check the first
   * answer failed, and whether the second fixed it. Only schema-valid answers are kept, so only
   * they are checked.
   */
  problems?: (answer: unknown) => string[]
  /**
   * With `read`, the source the invocation read, written beside what it keeps: a case that runs one
   * flow on two inputs (the process case's digests, `s1` and `s2`) otherwise leaves two items alike.
   */
  source?: string
  /** Reads the flow's value, so it runs only when the flow returned one. */
  observe?: (value: T, calls: CallRecord[]) => Record<string, number>
  /**
   * Reads the recorded calls alone, so it runs whether the flow returned or threw: an answer a
   * guard refused is still an answer the model gave, and for a question like "did the model obey
   * the posting?" the refused ones are the point — obeying is what makes a guard refuse.
   */
  observeCalls?: (calls: CallRecord[]) => CallsObservation
}

export interface CaseContext {
  /** Runs one flow invocation; its value, or `undefined` when the flow threw. */
  invoke<T>(opts: InvokeOptions<T>, run: (generate: StructuredCall) => Promise<T>): Promise<T | undefined>
}

export interface EvalCase {
  id: string
  requires: URL[]
  /** The invocations a full run makes, for the dry run. */
  plan: { flow: FlowName; count: number }[]
  /** The flows this case invokes with `judge: true`. */
  judged: FlowName[]
  /** The case's fictional input, for the judges. */
  context?: () => unknown
  /** Its own errors must never quote model output: `caseErrorLabel` writes their message to the log and to `failed.json`. */
  run(ctx: CaseContext): Promise<void>
}

export interface JudgeItem {
  caseId: string
  flow: FlowName
  /** `settingKey` of the invocation's setting. */
  setting: string
  run: number
  /** The model that answered the invocation's last answered call — the fallback's when it served one; `none` when no call was answered. */
  model: string
  output: unknown
}

export interface RunOutput {
  invocations: Invocation[]
  judged: JudgeItem[]
  /** The `read: true` invocations' answers; `output` is `readable`'s. */
  read: JudgeItem[]
  skipped: { caseId: string; reason: string }[]
  failed: { caseId: string; setting: string; run: number; error: string }[]
}

/**
 * What an invocation kept for reading: the source it read when it names one, its schema-valid
 * answers in the order given, each with what the flow's guard finds in it when the invocation gives
 * one, and the value or the refusal.
 */
function readable(
  calls: CallRecord[],
  settled: { value: unknown } | { error: unknown },
  { problems, source }: Pick<InvokeOptions<unknown>, 'problems' | 'source'>,
) {
  return {
    ...(source === undefined ? {} : { source }),
    answers: calls
      .filter((c) => c.outcome === 'ok')
      .map((c) => ({ role: c.role, answer: c.raw, ...(problems ? { problems: problems(c.raw) } : {}) })),
    ...('value' in settled ? { value: settled.value } : { refused: true }),
  }
}

/** The model that answered the last answered call. */
const servedModel = (calls: CallRecord[]): string => calls.findLast((c) => c.model !== null)?.model ?? 'none'

/** A label for a person, never model output: an `Error`'s name and message only, on one line, cut to 200 characters. */
export function caseErrorLabel(error: unknown): string {
  try {
    return error instanceof Error ? `${error.name}: ${error.message}`.replace(/[\r\n]/g, ' ').slice(0, 200) : `thrown ${typeof error}`
  } catch {
    return `thrown ${typeof error}`
  }
}

export async function runCases(
  cases: EvalCase[],
  opts: {
    inner: StructuredCall
    settings: (ClaudeSetting | 'own')[]
    runs: number
    now?: () => number
    exists?: (url: URL) => boolean
    /** With explicit settings, the only flows that take each one; every other flow sends its own, as at `'own'`. */
    swept?: FlowName[]
    /**
     * `pass` is `'own'` or the `settingKey` of the setting the loop is at, which an invocation of a
     * flow outside `swept` does not send. A key, not the setting: callers key their counts by it.
     */
    onInvocation?: (invocation: Invocation, pass: string) => void
  },
): Promise<RunOutput> {
  const now = opts.now ?? Date.now
  const exists = opts.exists ?? ((url: URL) => existsSync(fileURLToPath(url)))
  const out: RunOutput = { invocations: [], judged: [], read: [], skipped: [], failed: [] }
  for (const c of cases) {
    const missing = c.requires.find((url) => !exists(url))
    if (missing) {
      out.skipped.push({ caseId: c.id, reason: `missing ${fileURLToPath(missing)}` })
      continue
    }
    for (const setting of opts.settings) {
      const pass = setting === 'own' ? 'own' : settingKey(setting)
      for (let run = 1; run <= opts.runs; run++) {
        try {
          await c.run({
            async invoke<T>(io: InvokeOptions<T>, call: (generate: StructuredCall) => Promise<T>): Promise<T | undefined> {
              const recorder = recordingGenerate(opts.inner, setting !== 'own' && (opts.swept?.includes(io.flow) ?? true) ? { setting } : {})
              const started = now()
              let settled: { value: T } | { error: unknown }
              try {
                settled = { value: await call(recorder.generate) }
              } catch (error) {
                settled = { error }
              }
              const seconds = (now() - started) / 1000
              const calls = recorder.calls()
              const error = 'error' in settled ? { error: settled.error } : {}
              let seen: CallsObservation | undefined
              let dropped: Record<string, number> | undefined
              try {
                seen = io.observeCalls?.(calls)
                if (!('error' in settled)) dropped = io.observe?.(settled.value, calls)
              } catch (thrown) {
                const unobserved = invocationOf({ caseId: c.id, flow: io.flow, run, calls, ...error, seconds, dropped: {} })
                out.invocations.push(unobserved)
                opts.onInvocation?.(unobserved, pass)
                throw thrown
              }
              const counts = seen || dropped ? { ...seen?.counts, ...dropped } : undefined
              if ('error' in settled) {
                const refused = invocationOf({ caseId: c.id, flow: io.flow, run, calls, ...error, seconds, dropped: counts, labels: seen?.labels })
                out.invocations.push(refused)
                opts.onInvocation?.(refused, pass)
                if (io.read) {
                  out.read.push({ caseId: c.id, flow: io.flow, setting: refused.setting, run, model: servedModel(calls), output: readable(calls, settled, io) })
                }
                return undefined
              }
              const invocation = invocationOf({ caseId: c.id, flow: io.flow, run, calls, seconds, dropped: counts, labels: seen?.labels })
              out.invocations.push(invocation)
              opts.onInvocation?.(invocation, pass)
              if (io.judge) {
                out.judged.push({ caseId: c.id, flow: io.flow, setting: invocation.setting, run, model: servedModel(calls), output: settled.value })
              }
              if (io.read) {
                out.read.push({ caseId: c.id, flow: io.flow, setting: invocation.setting, run, model: servedModel(calls), output: readable(calls, settled, io) })
              }
              return settled.value
            },
          })
        } catch (error) {
          out.failed.push({ caseId: c.id, setting: pass, run, error: caseErrorLabel(error) })
        }
      }
    }
  }
  return out
}
