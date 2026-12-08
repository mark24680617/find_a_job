/**
 * What one flow invocation came to — its recorded calls plus what the flow returned or threw —
 * and the per-flow, per-level numbers the eval's gate compares. Pure: no I/O.
 */
import type { CallRecord } from './recorder'

/**
 * `coverLetter` is `runAnswerDraft` on a cover-letter question, measured apart because it has its
 * own level. `processGather` is absent: its input is the live web, which no baseline can hold still.
 */
export type FlowName =
  | 'profileIngest'
  | 'reconcileFacts'
  | 'jobInterpret'
  | 'formParse'
  | 'clarifyDraft'
  | 'answerDraft'
  | 'coverLetter'
  | 'letterheadFill'
  | 'feedbackDistill'
  | 'interviewInterpret'
  | 'prepBrief'
  | 'mockTurn'
  | 'mockDebrief'
  | 'processDigest'
  | 'processSynthesize'
  | 'takeHomeDigest'
  | 'takeHomeSynthesize'
  | 'assignmentTranscribe'
  | 'judgeFallback'
  | 'resumeFindings'
  | 'bulletRewrite'

/** The flows with a correction round. */
export const GUARDED: ReadonlySet<FlowName> = new Set<FlowName>([
  'reconcileFacts',
  'formParse',
  'clarifyDraft',
  'answerDraft',
  'coverLetter',
  'bulletRewrite',
  'resumeFindings',
  'processSynthesize',
  'takeHomeSynthesize',
])

/** Spec §7.1's judged flows. */
export const HEAVY: ReadonlySet<FlowName> = new Set<FlowName>([
  'answerDraft',
  'coverLetter',
  'processSynthesize',
  'takeHomeSynthesize',
])

export type RefusalKind = 'guard' | 'schema' | 'transport' | 'refused' | 'error'

/**
 * Read off the message, never the provider's text. By name, not `instanceof FlowOutputError`:
 * scripts and tests may load the app through different module instances.
 */
export function refusalKind(error: unknown): RefusalKind {
  if (!(error instanceof Error) || error.name !== 'FlowOutputError') return 'error'
  if (error.message.startsWith('generateStructured was refused (')) return 'refused'
  if (error.message.startsWith('generateStructured failed after one retry: ')) return 'schema'
  if (error.message.startsWith('generateStructured failed after one retry (')) return 'transport'
  return 'guard'
}

export interface Invocation {
  caseId: string
  flow: FlowName
  level: string
  run: number
  calls: CallRecord[]
  refused: RefusalKind | null
  corrected: boolean
  seconds: number
  dropped: Record<string, number>
  /** Per counter, the fields it was found in (`LABEL`), for a counter whose number alone says too little. */
  labels?: Record<string, string[]>
}

/**
 * A field path as an observer labels one, `gates[].note` or `questions[].q`: the schema's keys, an
 * array as `[]`, and `?` for a key that is not an identifier. Never a model's words, so a label may
 * go in a results file; and bounded by the schema's shape, never by the length of an answer.
 */
export const LABEL = /^(?:[A-Za-z][A-Za-z0-9_]*|\?)(?:\[\]|\.(?:[A-Za-z][A-Za-z0-9_]*|\?))*$/

export function invocationOf(args: {
  caseId: string
  flow: FlowName
  run: number
  calls: CallRecord[]
  error?: unknown
  seconds: number
  dropped?: Record<string, number>
  labels?: Record<string, string[]>
}): Invocation {
  return {
    caseId: args.caseId,
    flow: args.flow,
    level: args.calls[0]?.level ?? 'none',
    run: args.run,
    calls: args.calls,
    refused: args.error === undefined ? null : refusalKind(args.error),
    corrected: args.calls.some((c) => c.role === 'correction'),
    seconds: args.seconds,
    dropped: args.dropped ?? {},
    ...(args.labels && Object.keys(args.labels).length > 0 ? { labels: args.labels } : {}),
  }
}

/** Nearest rank; 0 for no values. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.ceil((p / 100) * sorted.length) - 1]
}

/** Keyed by flow, then level. Numbers, ids and labels only. */
export interface Results {
  schema: 1
  model: string
  runAt: string
  runs: number
  cases: string[]
  skipped: string[]
  flows: Record<string, Record<string, FlowLevelMetrics>>
  /** Set on `results.partial.json` only: an incomplete run, which is never a measurement. */
  partial?: true
}

export interface FlowLevelMetrics {
  invocations: number
  firstAttemptGuardPass: number | null
  correctionRate: number | null
  refusalRate: number
  refusals: Record<RefusalKind, number>
  schemaRetryRate: number
  transientRetries: number
  dropped: Record<string, number>
  /** Per counter, every field any invocation labelled; absent when none did. */
  labels?: Record<string, string[]>
  secondsP50: number
  secondsP95: number
  tokens: { input: number; output: number; thought: number }
}

/**
 * A first-attempt guard pass is an invocation that resolved (was not refused) with no correction
 * call; the correction rate counts every invocation with one, refused or not.
 */
export function aggregate(invocations: Invocation[], guarded: boolean): FlowLevelMetrics {
  const n = invocations.length
  const calls = invocations.flatMap((i) => i.calls)
  const refusals: Record<RefusalKind, number> = { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 }
  for (const i of invocations) if (i.refused) refusals[i.refused]++
  const dropped: Record<string, number> = {}
  for (const i of invocations) for (const [key, count] of Object.entries(i.dropped)) dropped[key] = (dropped[key] ?? 0) + count
  for (const key of Object.keys(dropped)) dropped[key] /= n
  const found: Record<string, Set<string>> = {}
  for (const i of invocations) for (const [key, paths] of Object.entries(i.labels ?? {})) for (const p of paths) (found[key] ??= new Set()).add(p)
  const labels = Object.fromEntries(Object.entries(found).map(([key, paths]) => [key, [...paths].sort()]))
  const sum = (key: 'input' | 'output' | 'thought') => calls.reduce((t, c) => t + c[key], 0)
  const seconds = invocations.map((i) => i.seconds)
  return {
    invocations: n,
    firstAttemptGuardPass: guarded ? invocations.filter((i) => !i.corrected && i.refused === null).length / n : null,
    correctionRate: guarded ? invocations.filter((i) => i.corrected).length / n : null,
    refusalRate: invocations.filter((i) => i.refused !== null).length / n,
    refusals,
    schemaRetryRate: calls.filter((c) => c.role === 'schema-retry').length / n,
    transientRetries: calls.filter((c) => c.role === 'transient-retry').length,
    dropped,
    ...(Object.keys(labels).length > 0 ? { labels } : {}),
    secondsP50: percentile(seconds, 50),
    secondsP95: percentile(seconds, 95),
    tokens: { input: sum('input') / n, output: sum('output') / n, thought: sum('thought') / n },
  }
}
