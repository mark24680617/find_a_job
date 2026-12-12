/**
 * The gate: a run's invocations become numbers-only results, two results become a baseline (their
 * mean, and their spread as each gated metric's noise), and a later run passes only if every gated
 * metric meets or beats the baseline within its noise. Pure: no I/O. Results and baselines hold
 * numbers, ids and labels only — never an invocation, whose calls carry the model's answers.
 */
import { GUARDED, aggregate, type FlowLevelMetrics, type FlowName, type Invocation, type Results } from './metrics'

export function resultsOf(args: {
  model: string
  runAt: string
  runs: number
  cases: string[]
  skipped: string[]
  invocations: Invocation[]
}): Results {
  // Groups come from the invocations that exist, so `aggregate` never sees an empty one (NaN rates).
  const groups: Record<string, Record<string, Invocation[]>> = {}
  for (const i of args.invocations) ((groups[i.flow] ??= {})[i.setting] ??= []).push(i)
  const flows: Results['flows'] = {}
  for (const [flow, settings] of Object.entries(groups)) {
    flows[flow] = {}
    for (const [setting, invocations] of Object.entries(settings)) {
      flows[flow][setting] = aggregate(invocations, GUARDED.has(flow as FlowName))
    }
  }
  return { schema: 1, model: args.model, runAt: args.runAt, runs: args.runs, cases: args.cases, skipped: args.skipped, flows }
}

export interface Noise {
  [metric: string]: number
}

export interface Baseline {
  schema: 1
  model: string
  from: [string, string]
  runs: number
  flows: Record<string, Record<string, { value: FlowLevelMetrics; noise: Noise }>>
}

/**
 * Measurements, not guards in code: reported, not gated. Task 5's counters, for later work, and
 * the process digest's stages with a length and without, where more is not worse.
 */
export const REPORTED_ONLY: ReadonlySet<string> = new Set(['addsNotExtracted', 'secondLookKept', 'stagesTimed', 'stagesUntimed'])

/**
 * Each gated metric's direction. `dropped.*` stands for every dropped counter not in
 * `REPORTED_ONLY`. `transientRetries` and `refusals.*` are reported, not gated: they measure the
 * day's network as much as the model. So are `fallbackServed`, which counts the API's refusal
 * fallback, and the cache counts: no request asks for caching, so they say what the API did.
 * `tokens.output` holds Claude's thinking too.
 */
export const GATED: Readonly<Record<string, 'higher' | 'lower'>> = {
  firstAttemptGuardPass: 'higher',
  correctionRate: 'lower',
  refusalRate: 'lower',
  schemaRetryRate: 'lower',
  'dropped.*': 'lower',
  secondsP50: 'lower',
  secondsP95: 'lower',
  'tokens.input': 'lower',
  'tokens.output': 'lower',
}

/** The gated metrics of one flow × setting, by name, in `GATED`'s order. */
function gatedOf(m: FlowLevelMetrics): [string, number | null][] {
  return [
    ['firstAttemptGuardPass', m.firstAttemptGuardPass],
    ['correctionRate', m.correctionRate],
    ['refusalRate', m.refusalRate],
    ['schemaRetryRate', m.schemaRetryRate],
    ...Object.entries(m.dropped)
      .filter(([key]) => !REPORTED_ONLY.has(key))
      .map(([key, count]): [string, number] => [`dropped.${key}`, count]),
    ['secondsP50', m.secondsP50],
    ['secondsP95', m.secondsP95],
    ['tokens.input', m.tokens.input],
    ['tokens.output', m.tokens.output],
  ]
}

const mean = (x: number, y: number): number => (x + y) / 2

/**
 * A dropped counter one run lacks is 0: only a group whose every invocation went unobserved lacks
 * it — refused, for an observer of the value; an observer of the calls (`observeCalls`) reads a
 * refused invocation too — and `aggregate` already counts an unobserved invocation as 0. The
 * labels say where a counter was found, not how often, so a baseline keeps none.
 */
function meanOf(a: FlowLevelMetrics, b: FlowLevelMetrics): FlowLevelMetrics {
  const refusals = { ...a.refusals }
  for (const kind of Object.keys(refusals) as (keyof typeof refusals)[]) refusals[kind] = mean(a.refusals[kind], b.refusals[kind])
  const dropped: Record<string, number> = {}
  for (const key of new Set([...Object.keys(a.dropped), ...Object.keys(b.dropped)])) {
    dropped[key] = mean(a.dropped[key] ?? 0, b.dropped[key] ?? 0)
  }
  return {
    invocations: mean(a.invocations, b.invocations),
    firstAttemptGuardPass:
      a.firstAttemptGuardPass === null || b.firstAttemptGuardPass === null ? null : mean(a.firstAttemptGuardPass, b.firstAttemptGuardPass),
    correctionRate: a.correctionRate === null || b.correctionRate === null ? null : mean(a.correctionRate, b.correctionRate),
    refusalRate: mean(a.refusalRate, b.refusalRate),
    refusals,
    schemaRetryRate: mean(a.schemaRetryRate, b.schemaRetryRate),
    transientRetries: mean(a.transientRetries, b.transientRetries),
    fallbackServed: mean(a.fallbackServed, b.fallbackServed),
    dropped,
    secondsP50: mean(a.secondsP50, b.secondsP50),
    secondsP95: mean(a.secondsP95, b.secondsP95),
    tokens: {
      input: mean(a.tokens.input, b.tokens.input),
      output: mean(a.tokens.output, b.tokens.output),
      cacheRead: mean(a.tokens.cacheRead, b.tokens.cacheRead),
      cacheWrite: mean(a.tokens.cacheWrite, b.tokens.cacheWrite),
    },
  }
}

const pairsOf = (r: Results): string[] =>
  Object.entries(r.flows).flatMap(([flow, settings]) => Object.keys(settings).map((setting) => `${flow} ${setting}`))

/**
 * Absolute floors under the 10% one, which alone is too tight near zero: a baseline of a few output
 * tokens would fail a run on a few more, and a 0.2 s call would fail on a 20 ms change.
 */
export const SECONDS_FLOOR = 0.5
export const TOKENS_FLOOR = 50

/**
 * Refuses two runs that cannot be compared or averaged. Each gated metric's noise is the runs'
 * spread, floored so two runs that agree exactly do not fail every later change: rates and
 * `dropped.*` at 1 / invocations, seconds at the larger of 10% of the value and `SECONDS_FLOOR`,
 * tokens at the larger of 10% of the value and `TOKENS_FLOOR`. A metric with no value (a flow
 * outside `GUARDED`) has no noise.
 */
export function writeBaseline(a: Results, b: Results): Baseline | { error: string } {
  if (a.runAt === b.runAt) return { error: 'the two runs are the same run' }
  if (a.model !== b.model) return { error: `the two runs are on different models (${a.model}, ${b.model})` }
  if (a.runs !== b.runs) return { error: `the two runs differ in runs per case (${a.runs}, ${b.runs})` }
  const pairsA = pairsOf(a)
  const pairsB = pairsOf(b)
  const onlyA = pairsA.filter((p) => !pairsB.includes(p))
  const onlyB = pairsB.filter((p) => !pairsA.includes(p))
  if (onlyA.length > 0 || onlyB.length > 0) {
    return {
      error: `the two runs cover different flows × settings (only in the first: ${onlyA.join(', ') || 'none'}; only in the second: ${onlyB.join(', ') || 'none'})`,
    }
  }
  const flows: Baseline['flows'] = {}
  for (const [flow, settings] of Object.entries(a.flows)) {
    flows[flow] = {}
    for (const [setting, x] of Object.entries(settings)) {
      const y = b.flows[flow][setting]
      if (x.invocations !== y.invocations) {
        return { error: `the two runs differ in invocations for ${flow} ${setting} (${x.invocations}, ${y.invocations})` }
      }
      const value = meanOf(x, y)
      const xs = new Map(gatedOf(x))
      const ys = new Map(gatedOf(y))
      const noise: Noise = {}
      for (const [metric, v] of gatedOf(value)) {
        if (v === null) continue
        const floor = metric.startsWith('seconds')
          ? Math.max(0.1 * v, SECONDS_FLOOR)
          : metric.startsWith('tokens.')
            ? Math.max(0.1 * v, TOKENS_FLOOR)
            : 1 / value.invocations
        noise[metric] = Math.max(Math.abs((xs.get(metric) ?? 0) - (ys.get(metric) ?? 0)), floor)
      }
      flows[flow][setting] = { value, noise }
    }
  }
  return { schema: 1, model: a.model, from: [a.runAt, b.runAt], runs: a.runs, flows }
}

export interface CompareRow {
  flow: string
  setting: string
  metric: string
  baseline: number | null
  value: number | null
  noise: number
  verdict: 'pass' | 'fail' | 'new' | 'missing'
}

/**
 * Sums of floats land a hair off the decimal they stand for (a baseline meaned from 0.2 and 0.4,
 * less its 0.2 spread, is 0.10000000000000003). Far below any step a rate (1 / invocations), a
 * second or a token can take, so it never passes a real regression.
 */
const EPSILON = 1e-9

/** Throws on a metric `GATED` does not name, rather than letting it fall to lower-is-better. */
function directionOf(metric: string): 'higher' | 'lower' {
  const direction = GATED[metric.startsWith('dropped.') ? 'dropped.*' : metric]
  if (direction === undefined) throw new Error(`no direction in GATED for the metric ${metric}`)
  return direction
}

function verdictOf(metric: string, baseline: number | null | undefined, value: number | null, noise: number): CompareRow['verdict'] {
  const direction = directionOf(metric)
  if (baseline === undefined) return 'new'
  // Null in both: the metric does not apply to this flow (outside GUARDED), so there is nothing to gate.
  if (baseline === null) return value === null ? 'pass' : 'new'
  // A gated number that disappears is a structural change, not a pass.
  if (value === null) return 'fail'
  const ok = direction === 'higher' ? value >= baseline - noise - EPSILON : value <= baseline + noise + EPSILON
  return ok ? 'pass' : 'fail'
}

/**
 * One row per gated metric of each flow × setting the run covers. A flow × setting or metric the
 * baseline lacks is `'new'`; a run on another model is still compared, and its first row says so.
 * Less evidence than the baseline's is `'missing'` and counted in `missing`: fewer runs (a row
 * after the model row), fewer invocations in a flow × setting, a baseline gated metric the run's same
 * flow × setting no longer reports, or a baseline flow × setting the run lacks (a coverage row); more
 * is `'new'`. None of these fails by itself — a run filtered by flow or case covers less on
 * purpose — so the caller decides what a gap in an unfiltered run means.
 */
export function compare(results: Results, baseline: Baseline): { pass: boolean; rows: CompareRow[]; missing: number } {
  const rows: CompareRow[] = []
  if (results.model !== baseline.model) {
    rows.push({ flow: '', setting: '', metric: 'model', baseline: null, value: null, noise: 0, verdict: 'new' })
  }
  if (results.runs !== baseline.runs) {
    const verdict = results.runs < baseline.runs ? 'missing' : 'new'
    rows.push({ flow: '', setting: '', metric: 'runs', baseline: baseline.runs, value: results.runs, noise: 0, verdict })
  }
  for (const [flow, settings] of Object.entries(results.flows)) {
    for (const [setting, metrics] of Object.entries(settings)) {
      const known = baseline.flows[flow]?.[setting]
      if (known && metrics.invocations !== known.value.invocations) {
        const verdict = metrics.invocations < known.value.invocations ? 'missing' : 'new'
        rows.push({ flow, setting, metric: 'invocations', baseline: known.value.invocations, value: metrics.invocations, noise: 0, verdict })
      }
      const was = new Map(known ? gatedOf(known.value) : [])
      const now = gatedOf(metrics)
      for (const [metric, value] of now) {
        const noise = known?.noise[metric] ?? 0
        rows.push({ flow, setting, metric, baseline: was.get(metric) ?? null, value, noise, verdict: verdictOf(metric, was.get(metric), value, noise) })
      }
      for (const [metric, baseline] of was) {
        if (now.some(([m]) => m === metric)) continue
        rows.push({ flow, setting, metric, baseline, value: null, noise: known?.noise[metric] ?? 0, verdict: 'missing' })
      }
    }
  }
  for (const [flow, settings] of Object.entries(baseline.flows)) {
    for (const setting of Object.keys(settings)) {
      if (results.flows[flow]?.[setting]) continue
      rows.push({ flow, setting, metric: 'coverage', baseline: null, value: null, noise: 0, verdict: 'missing' })
    }
  }
  return { pass: rows.every((r) => r.verdict !== 'fail'), rows, missing: rows.filter((r) => r.verdict === 'missing').length }
}

/** The gated rates bounded in [0, 1]. */
const RATES = ['firstAttemptGuardPass', 'correctionRate', 'refusalRate'] as const

/**
 * Every gated rate whose band is so wide that no run can fail it: a higher-is-better rate whose
 * band reaches 0, or a lower-is-better one whose band reaches 1 (with `compare`'s own ε). Seconds,
 * tokens and `dropped.*` have no upper bound, so they are never listed.
 * Nor is `schemaRetryRate`: it is a count of retry calls per invocation, not a share, so it can pass 1.
 */
export function deafMetrics(baseline: Baseline): { flow: string; setting: string; metric: string; value: number; noise: number }[] {
  const deaf: { flow: string; setting: string; metric: string; value: number; noise: number }[] = []
  for (const [flow, settings] of Object.entries(baseline.flows)) {
    for (const [setting, { value: m, noise }] of Object.entries(settings)) {
      for (const metric of RATES) {
        const value = m[metric]
        if (value === null) continue
        const wide = directionOf(metric) === 'higher' ? value - noise[metric] <= EPSILON : value + noise[metric] >= 1 - EPSILON
        if (wide) deaf.push({ flow, setting, metric, value, noise: noise[metric] })
      }
    }
  }
  return deaf
}
