import { describe, it, expect } from 'vitest'
import type { CallRecord } from '../scripts/eval/recorder'
import type { FlowLevelMetrics, Invocation, Results } from '../scripts/eval/metrics'
import {
  GATED,
  SECONDS_FLOOR,
  TOKENS_FLOOR,
  compare,
  deafMetrics,
  resultsOf,
  writeBaseline,
  type Baseline,
} from '../scripts/eval/baseline'

/** The setting keys rows are keyed by. */
const HIGH = 'claude-opus-5-5/high'
const MEDIUM = 'claude-opus-5-5/medium'
const SONNET = 'claude-sonnet-5-5/high'

const call = (over: Partial<CallRecord> = {}): CallRecord => ({
  role: 'initial',
  outcome: 'ok',
  setting: 'claude-opus-5-5/high',
  ms: 2000,
  input: 1000,
  output: 200,
  cacheRead: 0,
  cacheWrite: 0,
  promptChars: 4000,
  media: { image: 0, pdf: 0 },
  model: 'claude-opus-5-5',
  raw: undefined,
  ...over,
})

const inv = (over: Partial<Invocation> = {}): Invocation => ({
  caseId: 'case-1',
  flow: 'answerDraft',
  setting: HIGH,
  run: 1,
  calls: [call()],
  refused: null,
  corrected: false,
  seconds: 2,
  dropped: {},
  ...over,
})

const resultsFrom = (invocations: Invocation[], over: Partial<Results> = {}): Results => ({
  ...resultsOf({ model: 'model-a', runAt: '2026-11-19T10:00:00Z', runs: 3, cases: ['case-1'], skipped: [], invocations }),
  ...over,
})

const metrics = (over: Partial<FlowLevelMetrics> = {}): FlowLevelMetrics => ({
  invocations: 10,
  firstAttemptGuardPass: 0.7,
  correctionRate: 0.3,
  refusalRate: 0,
  refusals: { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 },
  schemaRetryRate: 0,
  transientRetries: 0,
  fallbackServed: 0,
  dropped: {},
  secondsP50: 5,
  secondsP95: 10,
  tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
  ...over,
})

const results = (flows: Results['flows'], over: Partial<Results> = {}): Results => ({
  schema: 1,
  model: 'model-a',
  runAt: '2026-11-19T10:00:00Z',
  runs: 3,
  cases: ['case-1'],
  skipped: [],
  flows,
  ...over,
})

const later = { runAt: '2026-11-19T11:00:00Z' }

/** `b` is stamped as a later run: the same run twice is refused. */
const baselineOf = (a: Results, b: Results): Baseline => {
  const out = writeBaseline(a, { ...b, ...later })
  if ('error' in out) throw new Error(out.error)
  return out
}

const failing = (out: ReturnType<typeof compare>) => out.rows.filter((r) => r.verdict === 'fail').map((r) => r.metric)

/** Every path whose value is `null` once serialized — where a `NaN` would also land. */
const nullPaths = (v: unknown, path = ''): string[] =>
  v === null
    ? [path]
    : typeof v === 'object'
      ? Object.entries(v as object).flatMap(([k, x]) => nullPaths(x, path ? `${path}.${k}` : k))
      : []

describe('resultsOf', () => {
  it('writes no output or input text into results or a baseline', () => {
    const invocations = [
      inv({ calls: [call({ raw: { answer: 'SENTINEL-OUTPUT' } })] }),
      inv({ corrected: true, calls: [call({ raw: { answer: 'SENTINEL-OUTPUT' } }), call({ role: 'correction', raw: { answer: 'SENTINEL-OUTPUT' } })] }),
      inv({ flow: 'processDigest', setting: MEDIUM, calls: [call({ setting: MEDIUM, raw: ['SENTINEL-OUTPUT'] })], dropped: { quotesDropped: 1 } }),
    ]
    expect(JSON.stringify(invocations)).toContain('SENTINEL')
    const a = resultsFrom(invocations)
    const b = resultsFrom(invocations, { runAt: '2026-11-19T11:00:00Z' })
    expect(JSON.stringify(a)).not.toContain('SENTINEL')
    expect(JSON.stringify(baselineOf(a, b))).not.toContain('SENTINEL')
  })

  it('leaves out a flow or setting with no invocations, and serializes no NaN and no stray null', () => {
    const r = resultsFrom([inv(), inv({ corrected: true }), inv({ flow: 'processDigest', setting: MEDIUM })])
    expect(Object.keys(r.flows)).toEqual(['answerDraft', 'processDigest'])
    expect(Object.keys(r.flows.answerDraft)).toEqual([HIGH])
    expect(Object.keys(r.flows.processDigest)).toEqual([MEDIUM])
    expect(nullPaths(JSON.parse(JSON.stringify(r)))).toEqual([
      `flows.processDigest.${MEDIUM}.firstAttemptGuardPass`,
      `flows.processDigest.${MEDIUM}.correctionRate`,
    ])
  })

  it('counts the calls a fallback model served, and the cache tokens, per flow and setting', () => {
    const served = (model: string) => call({ model })
    const r = resultsFrom([
      inv({ calls: [served('claude-opus-4-8')] }),
      inv({ calls: [served(HIGH.split('/')[0]), call({ role: 'correction', model: 'claude-opus-4-8' })], corrected: true }),
      inv({ calls: [call({ outcome: 'refused', model: null })], refused: 'refused' }),
      inv({ calls: [call({ cacheRead: 300, cacheWrite: 100 })] }),
    ])
    expect(r.flows.answerDraft[HIGH].fallbackServed).toBe(2)
    expect(r.flows.answerDraft[HIGH].tokens).toEqual({ input: 1250, output: 250, cacheRead: 75, cacheWrite: 25 })
  })
})

describe('writeBaseline', () => {
  it('means the two runs and records their spread', () => {
    const a = results({ answerDraft: { [HIGH]: metrics({ secondsP95: 10, correctionRate: 0.2 }) } })
    const b = results({ answerDraft: { [HIGH]: metrics({ secondsP95: 14, correctionRate: 0.4 }) } }, { runAt: '2026-11-19T11:00:00Z' })
    const base = baselineOf(a, b)
    expect(base).toMatchObject({ schema: 1, model: 'model-a', from: ['2026-11-19T10:00:00Z', '2026-11-19T11:00:00Z'], runs: 3 })
    const { value, noise } = base.flows.answerDraft[HIGH]
    expect(value.secondsP95).toBe(12)
    expect(noise.secondsP95).toBe(4)
    expect(value.correctionRate).toBeCloseTo(0.3)
    expect(noise.correctionRate).toBeCloseTo(0.2)
  })

  it('floors the noise when the two runs agree exactly', () => {
    const r = results({ answerDraft: { [HIGH]: metrics() } })
    const { value, noise } = baselineOf(r, r).flows.answerDraft[HIGH]
    expect(noise.correctionRate).toBeCloseTo(0.1)
    // A value whose 10% clears the absolute floor, so the 10% rule is what governs.
    expect(0.1 * value.secondsP95).toBeGreaterThan(SECONDS_FLOOR)
    expect(noise.secondsP95).toBeCloseTo(0.1 * value.secondsP95)
  })

  it('floors seconds and tokens near zero at an absolute amount', () => {
    const near = metrics({ secondsP50: 0.2, tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 } })
    const gate = baselineOf(results({ answerDraft: { [HIGH]: near } }), results({ answerDraft: { [HIGH]: near } }))
    expect(gate.flows.answerDraft[HIGH].noise.secondsP50).toBe(SECONDS_FLOOR)
    expect(gate.flows.answerDraft[HIGH].noise['tokens.output']).toBe(TOKENS_FLOOR)
    const output = (n: number) => compare(results({ answerDraft: { [HIGH]: { ...near, tokens: { ...near.tokens, output: n } } } }), gate)
    expect(output(40).pass).toBe(true)
    expect(failing(output(60))).toEqual(['tokens.output'])
  })

  it('means the fallback count and the cache tokens, and gates neither', () => {
    const quiet = metrics({ fallbackServed: 0, tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 } })
    const busy = metrics({ fallbackServed: 4, tokens: { input: 1000, output: 500, cacheRead: 800, cacheWrite: 200 } })
    const gate = baselineOf(results({ answerDraft: { [HIGH]: quiet } }), results({ answerDraft: { [HIGH]: busy } }))
    expect(gate.flows.answerDraft[HIGH].value).toMatchObject({ fallbackServed: 2, tokens: { cacheRead: 400, cacheWrite: 100 } })
    expect(Object.keys(gate.flows.answerDraft[HIGH].noise).filter((m) => /fallback|cache/.test(m))).toEqual([])
    const more = metrics({ fallbackServed: 40, tokens: { input: 1000, output: 500, cacheRead: 9_000, cacheWrite: 9_000 } })
    expect(compare(results({ answerDraft: { [HIGH]: more } }), gate).pass).toBe(true)
  })

  it('refuses two runs that cannot be compared', () => {
    const flows = { answerDraft: { [HIGH]: metrics() } }
    expect(writeBaseline(results(flows), results(flows))).toEqual({ error: 'the two runs are the same run' })
    expect(writeBaseline(results(flows), results(flows, { ...later, model: 'model-b' }))).toEqual({
      error: expect.stringContaining('different models (model-a, model-b)'),
    })
    expect(writeBaseline(results(flows), results(flows, { ...later, runs: 2 }))).toEqual({
      error: expect.stringContaining('runs per case (3, 2)'),
    })
    expect(writeBaseline(results({ answerDraft: { [HIGH]: metrics(), [MEDIUM]: metrics() } }), results(flows, later))).toEqual({
      error: expect.stringContaining(`only in the first: answerDraft ${MEDIUM}`),
    })
    expect(
      writeBaseline(
        results({ answerDraft: { [HIGH]: metrics() }, coverLetter: { [MEDIUM]: metrics({ invocations: 9 }) } }),
        results({ answerDraft: { [HIGH]: metrics() }, coverLetter: { [MEDIUM]: metrics() } }, later),
      ),
    ).toEqual({ error: `the two runs differ in invocations for coverLetter ${MEDIUM} (9, 10)` })
  })

  it('lists every rate the gate cannot fail, and nothing in a normal baseline', () => {
    const wide = baselineOf(
      results({ answerDraft: { [HIGH]: metrics({ correctionRate: 0 }) } }),
      results({ answerDraft: { [HIGH]: metrics({ correctionRate: 1 }) } }),
    )
    expect(deafMetrics(wide)).toEqual([{ flow: 'answerDraft', setting: HIGH, metric: 'correctionRate', value: 0.5, noise: 1 }])
    // Schema retries are calls per invocation, not a share: a band past 1 can still be failed.
    const retries = baselineOf(
      results({ answerDraft: { [HIGH]: metrics({ schemaRetryRate: 0 }) } }),
      results({ answerDraft: { [HIGH]: metrics({ schemaRetryRate: 1.2 }) } }),
    )
    expect(retries.flows.answerDraft[HIGH].value.schemaRetryRate + retries.flows.answerDraft[HIGH].noise.schemaRetryRate).toBeGreaterThan(1)
    expect(deafMetrics(retries)).toEqual([])
    const normal = results({ answerDraft: { [HIGH]: metrics() }, processDigest: { [MEDIUM]: metrics({ firstAttemptGuardPass: null, correctionRate: null }) } })
    expect(deafMetrics(baselineOf(normal, normal))).toEqual([])
  })
})

describe('compare', () => {
  const base = baselineOf(results({ answerDraft: { [HIGH]: metrics() } }), results({ answerDraft: { [HIGH]: metrics() } }))

  it('passes a result inside the noise and fails one outside', () => {
    const run = (over: Partial<FlowLevelMetrics>) => compare(results({ answerDraft: { [HIGH]: metrics(over) } }), base)
    expect(run({ correctionRate: 0.39 }).pass).toBe(true)
    expect(failing(run({ correctionRate: 0.41 }))).toEqual(['correctionRate'])
    expect(run({ firstAttemptGuardPass: 0.61 }).pass).toBe(true)
    expect(failing(run({ firstAttemptGuardPass: 0.59 }))).toEqual(['firstAttemptGuardPass'])
    expect(run({ firstAttemptGuardPass: 0.59 }).pass).toBe(false)
    // Exactly on the edge of a baseline whose mean and spread are float sums (0.3 ± 0.2).
    const edge = baselineOf(
      results({ answerDraft: { [HIGH]: metrics({ firstAttemptGuardPass: 0.2 }) } }),
      results({ answerDraft: { [HIGH]: metrics({ firstAttemptGuardPass: 0.4 }) } }),
    )
    expect(compare(results({ answerDraft: { [HIGH]: metrics({ firstAttemptGuardPass: 0.1 }) } }), edge).pass).toBe(true)
    expect(compare(results({ answerDraft: { [HIGH]: metrics({ firstAttemptGuardPass: 0 }) } }), edge).pass).toBe(false)
  })

  it('fails a run whose early refusals lower its correction rate', () => {
    const clean = Array.from({ length: 10 }, () => inv())
    const refusedEarly = inv({ refused: 'refused', calls: [call({ outcome: 'refused' })] })
    const run = [...Array.from({ length: 7 }, () => inv()), refusedEarly, refusedEarly, refusedEarly]
    const out = compare(resultsFrom(run), baselineOf(resultsFrom(clean), resultsFrom(clean)))
    expect(out.pass).toBe(false)
    expect(failing(out)).toEqual(['firstAttemptGuardPass', 'refusalRate'])
  })

  it('fails early refusals that replace corrections through refusalRate alone', () => {
    // Three corrections become three refusals before any correction: correctionRate falls 0.3 → 0
    // and passes, firstAttemptGuardPass stays 0.7 and passes, so only refusalRate holds the gate.
    const corrected = inv({ corrected: true, calls: [call(), call({ role: 'correction' })] })
    const refusedEarly = inv({ refused: 'refused', calls: [call({ outcome: 'refused' })] })
    const clean = Array.from({ length: 7 }, () => inv())
    const gate = baselineOf(resultsFrom([...clean, corrected, corrected, corrected]), resultsFrom([...clean, corrected, corrected, corrected]))
    const out = compare(resultsFrom([...clean, refusedEarly, refusedEarly, refusedEarly]), gate)
    const row = (metric: string) => out.rows.find((r) => r.metric === metric)
    expect(row('correctionRate')).toMatchObject({ baseline: 0.3, value: 0, verdict: 'pass' })
    expect(row('firstAttemptGuardPass')).toMatchObject({ baseline: 0.7, value: 0.7, verdict: 'pass' })
    expect(row('refusalRate')).toMatchObject({ baseline: 0, value: 0.3, verdict: 'fail' })
    expect(failing(out)).toEqual(['refusalRate'])
    expect(out.pass).toBe(false)
  })

  it('reports a flow or setting the baseline has never seen as new, and does not fail on it', () => {
    const out = compare(
      results({ answerDraft: { [HIGH]: metrics(), [SONNET]: metrics({ correctionRate: 0.9 }) }, coverLetter: { [HIGH]: metrics() } }),
      base,
    )
    expect(out.pass).toBe(true)
    const unseen = out.rows.filter((r) => r.flow === 'coverLetter' || r.setting === SONNET)
    expect(unseen.length).toBeGreaterThan(0)
    expect(unseen.every((r) => r.verdict === 'new' && r.baseline === null)).toBe(true)
    expect(out.rows.filter((r) => r.setting === HIGH && r.flow === 'answerDraft').every((r) => r.verdict === 'pass')).toBe(true)
  })

  it('does not gate transient retries or a reported-only counter', () => {
    const before = metrics({ transientRetries: 2, dropped: { addsNotExtracted: 0.5, storyDropped: 0.5 } })
    const gate = baselineOf(results({ reconcileFacts: { [HIGH]: before } }), results({ reconcileFacts: { [HIGH]: before } }))
    const after = metrics({ transientRetries: 20, dropped: { addsNotExtracted: 5, storyDropped: 0.5 } })
    expect(compare(results({ reconcileFacts: { [HIGH]: after } }), gate).pass).toBe(true)
    // Every other dropped counter is gated.
    const worse = metrics({ transientRetries: 2, dropped: { addsNotExtracted: 0.5, storyDropped: 5 } })
    expect(failing(compare(results({ reconcileFacts: { [HIGH]: worse } }), gate))).toEqual(['dropped.storyDropped'])
  })

  it('reports the process digest’s stage counts without gating them, and gates a labelled question', () => {
    // How many stages a digest returns, timed or not, is a measurement, not a drop: more is not worse.
    const before = metrics({ dropped: { quotesDropped: 0, stagesTimed: 1.5, stagesUntimed: 0.5, questionsLabelled: 0 } })
    const gate = baselineOf(results({ processDigest: { [HIGH]: before } }), results({ processDigest: { [HIGH]: before } }))
    const moved = metrics({ dropped: { quotesDropped: 0, stagesTimed: 0, stagesUntimed: 4, questionsLabelled: 0 } })
    expect(compare(results({ processDigest: { [HIGH]: moved } }), gate).pass).toBe(true)
    const labelled = metrics({ dropped: { quotesDropped: 0, stagesTimed: 1.5, stagesUntimed: 0.5, questionsLabelled: 2 } })
    expect(failing(compare(results({ processDigest: { [HIGH]: labelled } }), gate))).toEqual(['dropped.questionsLabelled'])
  })

  it('passes, never fails, the metrics a flow outside GUARDED does not have', () => {
    const r = resultsFrom([inv({ flow: 'processDigest' }), inv({ flow: 'processDigest' })])
    const out = compare(r, baselineOf(r, r))
    expect(out.pass).toBe(true)
    for (const metric of ['firstAttemptGuardPass', 'correctionRate']) {
      expect(out.rows.find((row) => row.metric === metric)).toEqual({
        flow: 'processDigest',
        setting: HIGH,
        metric,
        baseline: null,
        value: null,
        noise: 0,
        verdict: 'pass',
      })
    }
    expect(nullPaths(JSON.parse(JSON.stringify(out.rows))).every((p) => /\.(baseline|value)$/.test(p))).toBe(true)
  })

  it('fails a gated metric that disappears, and reports one that appears as new', () => {
    const unguarded = metrics({ firstAttemptGuardPass: null, correctionRate: null })
    const lost = compare(results({ answerDraft: { [HIGH]: unguarded } }), base)
    expect(lost.pass).toBe(false)
    expect(failing(lost)).toEqual(['firstAttemptGuardPass', 'correctionRate'])
    const gate = baselineOf(results({ processDigest: { [HIGH]: unguarded } }), results({ processDigest: { [HIGH]: unguarded } }))
    const gained = compare(results({ processDigest: { [HIGH]: metrics() } }), gate)
    expect(gained.pass).toBe(true)
    expect(gained.rows.filter((r) => r.verdict === 'new').map((r) => r.metric)).toEqual(['firstAttemptGuardPass', 'correctionRate'])
  })

  it('reports a gated metric of the baseline that the run no longer reports as missing', () => {
    const before = metrics({ dropped: { storyDropped: 0.5, addsNotExtracted: 0.5 } })
    const gate = baselineOf(results({ reconcileFacts: { [HIGH]: before } }), results({ reconcileFacts: { [HIGH]: before } }))
    // An observer's key renamed: the baseline's counter is no longer reported, so it would go ungated.
    const out = compare(results({ reconcileFacts: { [HIGH]: metrics({ dropped: { storyLost: 0 } }) } }), gate)
    expect(out.missing).toBe(1)
    expect(out.rows.filter((r) => r.verdict === 'missing')).toEqual([
      { flow: 'reconcileFacts', setting: HIGH, metric: 'dropped.storyDropped', baseline: 0.5, value: null, noise: 0.1, verdict: 'missing' },
    ])
  })

  it('lists each flow × setting the run does not cover as missing, without failing on it', () => {
    const both = { answerDraft: { [HIGH]: metrics() }, coverLetter: { [HIGH]: metrics() } }
    const gate = baselineOf(results(both), results(both))
    const partial = compare(results({ answerDraft: { [HIGH]: metrics() } }), gate)
    expect(partial.pass).toBe(true)
    expect(partial.missing).toBe(1)
    expect(partial.rows.filter((r) => r.verdict === 'missing')).toEqual([
      { flow: 'coverLetter', setting: HIGH, metric: 'coverage', baseline: null, value: null, noise: 0, verdict: 'missing' },
    ])
    expect(compare(results(both), gate).missing).toBe(0)
  })

  it('reports a run on fewer runs or invocations as missing, without failing on it', () => {
    const out = compare(results({ answerDraft: { [HIGH]: metrics({ invocations: 1 }) } }, { runs: 1 }), base)
    expect(out.pass).toBe(true)
    expect(out.missing).toBe(2)
    expect(out.rows.filter((r) => r.verdict === 'missing')).toEqual([
      { flow: '', setting: '', metric: 'runs', baseline: 3, value: 1, noise: 0, verdict: 'missing' },
      { flow: 'answerDraft', setting: HIGH, metric: 'invocations', baseline: 10, value: 1, noise: 0, verdict: 'missing' },
    ])
    const otherModel = compare(results({ answerDraft: { [HIGH]: metrics() } }, { runs: 1, model: 'model-b' }), base)
    expect(otherModel.rows.slice(0, 2).map((r) => r.metric)).toEqual(['model', 'runs'])
  })

  it('reports more runs or invocations than the baseline as new, and equal counts not at all', () => {
    const more = compare(results({ answerDraft: { [HIGH]: metrics({ invocations: 12 }) } }, { runs: 4 }), base)
    expect(more.missing).toBe(0)
    expect(more.rows.filter((r) => r.metric === 'runs' || r.metric === 'invocations').map((r) => [r.metric, r.verdict])).toEqual([
      ['runs', 'new'],
      ['invocations', 'new'],
    ])
    const same = compare(results({ answerDraft: { [HIGH]: metrics() } }), base)
    expect(same.rows.some((r) => r.metric === 'runs' || r.metric === 'invocations')).toBe(false)
  })

  it('gates exactly the metrics GATED names, no more and no fewer', () => {
    const NOT_METRICS = new Set(['model', 'runs', 'coverage', 'invocations'])
    const out = compare(
      results(
        { answerDraft: { [HIGH]: metrics({ invocations: 9, dropped: { storyDropped: 0, secondLookKept: 1 } }) } },
        { model: 'model-b', runs: 2 },
      ),
      baselineOf(
        results({ answerDraft: { [HIGH]: metrics() }, coverLetter: { [HIGH]: metrics() } }),
        results({ answerDraft: { [HIGH]: metrics() }, coverLetter: { [HIGH]: metrics() } }),
      ),
    )
    expect(new Set(out.rows.map((r) => r.metric).filter((m) => NOT_METRICS.has(m)))).toEqual(NOT_METRICS)
    const keys = out.rows.filter((r) => !NOT_METRICS.has(r.metric)).map((r) => (r.metric.startsWith('dropped.') ? 'dropped.*' : r.metric))
    expect(new Set(keys)).toEqual(new Set(Object.keys(GATED)))
  })

  it('compares a run on another model, and says so in its first row', () => {
    const out = compare(results({ answerDraft: { [HIGH]: metrics({ correctionRate: 0.41 }) } }, { model: 'model-b' }), base)
    expect(out.rows[0]).toEqual({ flow: '', setting: '', metric: 'model', baseline: null, value: null, noise: 0, verdict: 'new' })
    expect(failing(out)).toEqual(['correctionRate'])
  })
})
