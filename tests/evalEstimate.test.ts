import { describe, it, expect } from 'vitest'
import type { CallRecord } from '../scripts/eval/recorder'
import { aggregate, type FlowLevelMetrics, type FlowName, type Invocation, type Results } from '../scripts/eval/metrics'
import type { EvalCase, RunOutput } from '../scripts/eval/runner'
import {
  DEFAULT_ASSUMPTIONS,
  assumptionsFrom,
  costUsd,
  estimate,
  formatEstimate,
  plannedFrom,
  type Assumptions,
  type PlannedInvocation,
} from '../scripts/eval/estimate'

const planned = (over: Partial<PlannedInvocation> = {}): PlannedInvocation => ({
  caseId: 'case-1',
  flow: 'answerDraft',
  level: 'MEDIUM',
  promptChars: 10_000,
  media: { image: 0, pdf: 0 },
  structured: true,
  assumedLevel: false,
  ...over,
})

const assumptions: Assumptions = {
  ...DEFAULT_ASSUMPTIONS,
  outputTokens: { ...DEFAULT_ASSUMPTIONS.outputTokens, answerDraft: 500 },
  thoughtTokens: { ...DEFAULT_ASSUMPTIONS.thoughtTokens, MEDIUM: 1_000 },
}

const evalCase = (id: string, plan: EvalCase['plan']): EvalCase => ({ id, requires: [], plan, judged: [], run: async () => {} })

const call = (level: string, promptChars: number, over: Partial<CallRecord> = {}): CallRecord => ({
  role: 'initial',
  outcome: 'refused',
  level,
  ms: 0,
  input: 0,
  output: 0,
  thought: 0,
  promptChars,
  media: { image: 0, pdf: 0 },
  structured: true,
  raw: undefined,
  ...over,
})

const captured = (caseId: string, flow: FlowName, level: string, promptChars: number): Invocation => ({
  caseId,
  flow,
  level,
  run: 1,
  calls: [call(level, promptChars)],
  refused: 'refused',
  corrected: false,
  seconds: 0,
  dropped: {},
})

const capture = (invocations: Invocation[], skipped: RunOutput['skipped'] = []): RunOutput => ({
  invocations,
  judged: [],
  read: [],
  skipped,
  failed: [],
})

const metrics = (invocations: number, tokens: FlowLevelMetrics['tokens']): FlowLevelMetrics => ({
  invocations,
  firstAttemptGuardPass: 1,
  correctionRate: 0,
  refusalRate: 0,
  refusals: { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 },
  schemaRetryRate: 0,
  transientRetries: 0,
  dropped: {},
  secondsP50: 1,
  secondsP95: 1,
  tokens,
})

const results = (flows: Results['flows']): Results => ({
  schema: 1,
  model: 'test',
  runAt: '2026-11-19T00:00:00.000Z',
  runs: 3,
  cases: [],
  skipped: [],
  flows,
})

describe('estimate', () => {
  it('prices a call’s tokens with one formula: input at the input rate, output and thought at the output rate', () => {
    expect(costUsd({ input: 1_000_000, output: 0, thought: 0 })).toBe(1.5)
    expect(costUsd({ input: 0, output: 1_000_000, thought: 1_000_000 })).toBe(15)
  })

  it('prices one structured call at Hydrogen’s rate', () => {
    const e = estimate([planned()], 1, assumptions, [])
    expect(e.rows).toHaveLength(1)
    expect(e.rows[0].inputTokens).toBe(2_750)
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.015375, 6)
    expect(e.rows[0].ceilingUsd).toBeCloseTo(0.0615, 6)
    expect(e.totalExpectedUsd).toBeCloseTo(0.015375, 6)
    expect(e.totalCeilingUsd).toBeCloseTo(0.0615, 6)
  })

  it('multiplies by runs', () => {
    const e = estimate([planned()], 3, assumptions, [])
    expect(e.totalExpectedUsd).toBeCloseTo(0.046125, 6)
    expect(e.totalCeilingUsd).toBeCloseTo(0.1845, 6)
  })

  it('uses the assumed size for a step capture mode could not reach, and says so', () => {
    const e = estimate([planned({ flow: 'reconcileFacts', promptChars: null })], 1, assumptions, [])
    expect(e.rows[0].inputTokens).toBe(3_000 + 250)
    expect(e.rows[0].assumedInput).toBe(1)
  })

  it('lists every assumption under the figures', () => {
    const text = formatEstimate(estimate([planned()], 1, assumptions, []))
    expect(text).toContain('$1.50')
    expect(text).toContain('$7.50')
    expect(text).toContain('4 characters a token')
    expect(text).toContain('250')
    expect(text).toContain('1,100')
  })

  it('adds an image and a schema to a structured call’s input, and doubles an unguarded flow for the ceiling', () => {
    const e = estimate(
      [planned({ flow: 'profileIngest', promptChars: 4_001, media: { image: 1, pdf: 0 } })],
      1,
      DEFAULT_ASSUMPTIONS,
      [],
    )
    expect(e.rows[0].inputTokens).toBe(1_001 + 250 + 1_100)
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.0485265, 6)
    expect(e.rows[0].ceilingUsd).toBeCloseTo(0.097053, 6)
  })

  it('adds a PDF and no schema to an unstructured call’s input', () => {
    const e = estimate(
      [planned({ flow: 'takeHomeDigest', level: 'LOW', promptChars: 2_000, media: { image: 0, pdf: 1 }, structured: false })],
      1,
      DEFAULT_ASSUMPTIONS,
      [],
    )
    expect(e.rows[0].inputTokens).toBe(500 + 0 + 2_000)
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.0105, 6)
    expect(e.rows[0].ceilingUsd).toBeCloseTo(0.021, 6)
  })

  it('takes a flow’s thought override before the level’s', () => {
    const e = estimate(
      (['LOW', 'MEDIUM', 'HIGH'] as const).map((level) => planned({ flow: 'coverLetter', level })),
      1,
      DEFAULT_ASSUMPTIONS,
      [],
    )
    expect(e.rows.map((r) => [r.level, r.thoughtTokens])).toEqual([
      ['LOW', 500],
      ['MEDIUM', 20_000],
      ['HIGH', 40_000],
    ])
  })

  it('refuses a step with neither a captured nor an assumed size', () => {
    expect(() => estimate([planned({ flow: 'answerDraft', promptChars: null })], 1, DEFAULT_ASSUMPTIONS, [])).toThrow(
      /no prompt size/,
    )
  })

  it('names each flow whose own level was assumed', () => {
    const e = estimate([planned({ flow: 'reconcileFacts', level: 'HIGH', assumedLevel: true })], 1, assumptions, [])
    expect(e.rows[0].assumedLevel).toBe(1)
    expect(e.assumptions).toContain(
      'own level not captured for reconcileFacts: priced at HIGH until a measured run says otherwise',
    )
  })

  it('says which cases capture mode skipped, and why', () => {
    const e = estimate([planned()], 1, assumptions, [{ caseId: 'take-home', reason: 'missing /x/brief.txt' }])
    expect(e.assumptions).toContain('case take-home is not priced: capture mode skipped it (missing /x/brief.txt)')
    expect(formatEstimate(e)).toContain('case take-home is not priced')
  })
})

describe('plannedFrom', () => {
  it('reads an own-level plan’s level off its captured call, by position within case and flow', () => {
    const cases = [evalCase('process', [{ flow: 'processDigest', count: 2 }])]
    const out = plannedFrom(
      cases,
      capture([captured('process', 'processDigest', 'LOW', 100), captured('process', 'processDigest', 'LOW', 200)]),
      ['own'],
    )
    expect(out.map((p) => [p.level, p.promptChars, p.assumedLevel])).toEqual([
      ['LOW', 100, false],
      ['LOW', 200, false],
    ])
  })

  it('counts a flow’s positions on across its plan entries', () => {
    const cases = [
      evalCase('process', [
        { flow: 'processDigest', count: 1 },
        { flow: 'processSynthesize', count: 1 },
        { flow: 'processDigest', count: 1 },
      ]),
    ]
    const out = plannedFrom(
      cases,
      capture([captured('process', 'processDigest', 'LOW', 100), captured('process', 'processDigest', 'LOW', 200)]),
      ['own'],
    )
    expect(out.filter((p) => p.flow === 'processDigest').map((p) => p.promptChars)).toEqual([100, 200])
  })

  it('reads a flow’s own level off a call captured in another case', () => {
    const cases = [
      evalCase('one', [{ flow: 'answerDraft', count: 1 }]),
      evalCase('two', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'answerDraft', count: 1 },
      ]),
    ]
    const out = plannedFrom(
      cases,
      capture([captured('one', 'answerDraft', 'MEDIUM', 900), captured('two', 'profileIngest', 'MEDIUM', 500)]),
      ['own'],
    )
    expect(out.find((p) => p.caseId === 'two' && p.flow === 'answerDraft')).toMatchObject({
      level: 'MEDIUM',
      promptChars: null,
      assumedLevel: false,
    })
  })

  it('takes an own level from the invocation’s own captured call before another case’s', () => {
    const cases = [evalCase('one', [{ flow: 'answerDraft', count: 1 }]), evalCase('two', [{ flow: 'answerDraft', count: 1 }])]
    const out = plannedFrom(
      cases,
      capture([captured('one', 'answerDraft', 'LOW', 900), captured('two', 'answerDraft', 'HIGH', 900)]),
      ['own'],
    )
    expect(out.map((p) => [p.caseId, p.level])).toEqual([
      ['one', 'LOW'],
      ['two', 'HIGH'],
    ])
  })

  it('plans a flow no captured call reached at HIGH, and says so', () => {
    const cases = [
      evalCase('reconcile', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'reconcileFacts', count: 1 },
      ]),
    ]
    const out = plannedFrom(cases, capture([captured('reconcile', 'profileIngest', 'MEDIUM', 400)]), ['own'])
    expect(out[1]).toMatchObject({ flow: 'reconcileFacts', level: 'HIGH', promptChars: null, assumedLevel: true })
    expect(estimate(out, 1, DEFAULT_ASSUMPTIONS, []).assumptions).toContain(
      'own level not captured for reconcileFacts: priced at HIGH until a measured run says otherwise',
    )
  })

  it('uses an explicit level as given', () => {
    const cases = [
      evalCase('reconcile', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'reconcileFacts', count: 1 },
      ]),
    ]
    const out = plannedFrom(cases, capture([captured('reconcile', 'profileIngest', 'MEDIUM', 400)]), ['LOW', 'HIGH'])
    expect(out.map((p) => [p.flow, p.level, p.assumedLevel])).toEqual([
      ['profileIngest', 'LOW', false],
      ['reconcileFacts', 'LOW', false],
      ['profileIngest', 'HIGH', false],
      ['reconcileFacts', 'HIGH', false],
    ])
  })

  it('plans a flow a scoped sweep does not name at its own level in every pass, and one no captured call reached at HIGH', () => {
    const cases = [
      evalCase('process', [
        { flow: 'processDigest', count: 2 },
        { flow: 'processSynthesize', count: 1 },
      ]),
      evalCase('reconcile', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'reconcileFacts', count: 1 },
      ]),
    ]
    const out = plannedFrom(
      cases,
      capture([
        captured('process', 'processDigest', 'LOW', 100),
        captured('process', 'processDigest', 'LOW', 200),
        captured('reconcile', 'profileIngest', 'MEDIUM', 400),
      ]),
      ['LOW', 'HIGH'],
      ['processSynthesize', 'profileIngest'],
    )
    expect(out.map((p) => [p.flow, p.level, p.assumedLevel])).toEqual([
      ['processDigest', 'LOW', false],
      ['processDigest', 'LOW', false],
      ['processSynthesize', 'LOW', false],
      ['processDigest', 'LOW', false],
      ['processDigest', 'LOW', false],
      ['processSynthesize', 'HIGH', false],
      ['profileIngest', 'LOW', false],
      ['reconcileFacts', 'HIGH', true],
      ['profileIngest', 'HIGH', false],
      ['reconcileFacts', 'HIGH', true],
    ])
  })

  it('does not plan a case capture mode skipped', () => {
    const cases = [evalCase('job', [{ flow: 'jobInterpret', count: 1 }]), evalCase('take-home', [{ flow: 'takeHomeDigest', count: 2 }])]
    const out = plannedFrom(
      cases,
      capture([captured('job', 'jobInterpret', 'MEDIUM', 800)], [{ caseId: 'take-home', reason: 'missing /x/brief.txt' }]),
      ['own'],
    )
    expect(out.map((p) => p.caseId)).toEqual(['job'])
  })

  it('refuses a capture with more invocations of a flow than the case’s plan counts', () => {
    const mock = [evalCase('mock', [{ flow: 'mockTurn', count: 1 }])]
    expect(() =>
      plannedFrom(mock, capture([captured('mock', 'mockTurn', 'LOW', 10), captured('mock', 'mockTurn', 'LOW', 20)]), ['own']),
    ).toThrow('case mock: capture made 2 mockTurn invocations but its plan counts 1')
    expect(() => plannedFrom(mock, capture([captured('mock', 'mockDebrief', 'LOW', 10)]), ['own'])).toThrow(
      'case mock: capture made 1 mockDebrief invocations but its plan counts 0',
    )
  })
})

describe('assumptionsFrom', () => {
  it('replaces assumed output with a measured run’s means', () => {
    const a = assumptionsFrom(results({ answerDraft: { MEDIUM: metrics(3, { input: 1, output: 300, thought: 700 }) } }))
    expect(a.outputTokens.answerDraft).toBe(300)
    expect(a.thoughtOverride.answerDraft?.MEDIUM).toBe(700)
  })

  it('weights a flow’s measured output by invocations across its levels', () => {
    const a = assumptionsFrom(
      results({
        coverLetter: {
          LOW: metrics(1, { input: 1, output: 100, thought: 50 }),
          MEDIUM: metrics(3, { input: 1, output: 300, thought: 9_000 }),
        },
      }),
    )
    expect(a.outputTokens.coverLetter).toBe(250)
    expect(a.thoughtOverride.coverLetter).toEqual({ LOW: 50, MEDIUM: 9_000, HIGH: 40_000 })
    expect(a.outputTokens.answerDraft).toBe(DEFAULT_ASSUMPTIONS.outputTokens.answerDraft)
  })

  it('keeps a level’s assumptions when every measured call threw', () => {
    const refused = (run: number): Invocation => ({
      caseId: 'letter',
      flow: 'coverLetter',
      level: 'MEDIUM',
      run,
      calls: [call('MEDIUM', 9_000, { outcome: 'transient' }), call('MEDIUM', 9_000, { role: 'transient-retry', outcome: 'transient' })],
      refused: 'transport',
      corrected: false,
      seconds: 3,
      dropped: {},
    })
    const a = assumptionsFrom(results({ coverLetter: { MEDIUM: aggregate([refused(1), refused(2), refused(3)], true) } }))
    expect(a.outputTokens.coverLetter).toBe(900)
    expect(a.thoughtOverride.coverLetter?.MEDIUM).toBe(20_000)
  })

  it('ignores a level with no invocations, so the figure stays a number', () => {
    const a = assumptionsFrom(
      results({
        answerDraft: {
          LOW: aggregate([], true),
          MEDIUM: metrics(3, { input: 1, output: 300, thought: 700 }),
          HIGH: metrics(1, { input: 1, output: 100, thought: 0 }),
        },
      }),
    )
    expect(a.outputTokens.answerDraft).toBe(250)
    expect(a.thoughtOverride.answerDraft).toEqual({ MEDIUM: 700, HIGH: 0 })
    const e = estimate([planned({ level: 'LOW' })], 1, a, [])
    expect(Number.isFinite(e.totalCeilingUsd)).toBe(true)
  })
})
