/**
 * The loop around the recorder: every case at every thinking level, `runs` times, in sequence —
 * one model call at a time. Each flow invocation gets a recorder of its own and is timed whole,
 * retries and their pauses included. A case whose input file is absent is skipped, not failed.
 */
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { GenerateCall, ThinkingLevel } from '../../src/ai/genkit'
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
  invoke<T>(opts: InvokeOptions<T>, run: (generate: GenerateCall) => Promise<T>): Promise<T | undefined>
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
  level: string
  run: number
  model: string
  output: unknown
}

export interface RunOutput {
  invocations: Invocation[]
  judged: JudgeItem[]
  /** The `read: true` invocations' answers; `output` is `readable`'s. */
  read: JudgeItem[]
  skipped: { caseId: string; reason: string }[]
  failed: { caseId: string; level: string; run: number; error: string }[]
}

/** What an invocation kept for reading: its schema-valid answers in the order given, and the value or the refusal. */
function readable(calls: CallRecord[], settled: { value: unknown } | { error: unknown }) {
  return {
    answers: calls.filter((c) => c.outcome === 'ok').map((c) => ({ role: c.role, answer: c.raw })),
    ...('value' in settled ? { value: settled.value } : { refused: true }),
  }
}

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
    inner: GenerateCall
    levels: (ThinkingLevel | 'own')[]
    runs: number
    model: string
    now?: () => number
    exists?: (url: URL) => boolean
    /** With explicit levels, the only flows that take each one; every other flow sends its own, as at `'own'`. */
    swept?: FlowName[]
    /** `pass` is the level the loop is at, which an invocation of a flow outside `swept` does not send. */
    onInvocation?: (invocation: Invocation, pass: ThinkingLevel | 'own') => void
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
    for (const level of opts.levels) {
      for (let run = 1; run <= opts.runs; run++) {
        try {
          await c.run({
            async invoke<T>(io: InvokeOptions<T>, call: (generate: GenerateCall) => Promise<T>): Promise<T | undefined> {
              const recorder = recordingGenerate(opts.inner, level !== 'own' && (opts.swept?.includes(io.flow) ?? true) ? { level } : {})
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
                opts.onInvocation?.(unobserved, level)
                throw thrown
              }
              const counts = seen || dropped ? { ...seen?.counts, ...dropped } : undefined
              if ('error' in settled) {
                const refused = invocationOf({ caseId: c.id, flow: io.flow, run, calls, ...error, seconds, dropped: counts, labels: seen?.labels })
                out.invocations.push(refused)
                opts.onInvocation?.(refused, level)
                if (io.read) out.read.push({ caseId: c.id, flow: io.flow, level: refused.level, run, model: opts.model, output: readable(calls, settled) })
                return undefined
              }
              const invocation = invocationOf({ caseId: c.id, flow: io.flow, run, calls, seconds, dropped: counts, labels: seen?.labels })
              out.invocations.push(invocation)
              opts.onInvocation?.(invocation, level)
              if (io.judge) {
                out.judged.push({ caseId: c.id, flow: io.flow, level: invocation.level, run, model: opts.model, output: settled.value })
              }
              if (io.read) out.read.push({ caseId: c.id, flow: io.flow, level: invocation.level, run, model: opts.model, output: readable(calls, settled) })
              return settled.value
            },
          })
        } catch (error) {
          out.failed.push({ caseId: c.id, level, run, error: caseErrorLabel(error) })
        }
      }
    }
  }
  return out
}
