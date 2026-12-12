import { describe, it, expect } from 'vitest'
import type { CallRecord } from '../scripts/eval/recorder'
import { aggregate, type FlowLevelMetrics, type FlowName, type Invocation, type Results } from '../scripts/eval/metrics'
import type { EvalCase, RunOutput } from '../scripts/eval/runner'
import {
  DEFAULT_ASSUMPTIONS,
  FALLBACK_PRICE_FACTOR,
  PRICED_MODELS,
  PRICES,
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
  setting: 'claude-opus-5-5/medium',
  promptChars: 10_000,
  media: { image: 0, pdf: 0 },
  assumedSetting: false,
  ...over,
})

const assumptions: Assumptions = {
  ...DEFAULT_ASSUMPTIONS,
  outputTokens: { ...DEFAULT_ASSUMPTIONS.outputTokens, answerDraft: 500 },
  thinkingTokens: { ...DEFAULT_ASSUMPTIONS.thinkingTokens, medium: 1_000 },
}

const evalCase = (id: string, plan: EvalCase['plan']): EvalCase => ({ id, requires: [], plan, judged: [], run: async () => {} })

const call = (setting: string, promptChars: number, over: Partial<CallRecord> = {}): CallRecord => ({
  role: 'initial',
  outcome: 'refused',
  setting,
  model: null,
  ms: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  promptChars,
  media: { image: 0, pdf: 0 },
  raw: undefined,
  ...over,
})

const captured = (caseId: string, flow: FlowName, setting: string, promptChars: number): Invocation => ({
  caseId,
  flow,
  setting,
  run: 1,
  calls: [call(setting, promptChars)],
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
  fallbackServed: 0,
  dropped: {},
  secondsP50: 1,
  secondsP95: 1,
  tokens,
})

const output = (n: number) => ({ input: 1, output: n, cacheRead: 0, cacheWrite: 0 })

const results = (flows: Results['flows']): Results => ({
  schema: 1,
  model: 'claude',
  runAt: '2026-11-19T00:00:00.000Z',
  runs: 3,
  cases: [],
  skipped: [],
  flows,
})

const OPUS_MEDIUM = { model: 'claude-opus-5-5', effort: 'medium' } as const
const OPUS_XHIGH = { model: 'claude-opus-5-5', effort: 'xhigh' } as const

describe('prices', () => {
  it('prices Opus and Sonnet per million', () => {
    expect(costUsd('claude-opus-5-5', { input: 1e6, output: 1e6, cacheRead: 0, cacheWrite: 0 })).toBe(24)
    expect(costUsd('claude-sonnet-5-5', { input: 1e6, output: 0, cacheRead: 1e6, cacheWrite: 0 })).toBe(2.1)
  })

  it('prices each of the four counts at its own rate', () => {
    expect(PRICES['claude-opus-5-5']).toEqual({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 })
    expect(PRICES['claude-sonnet-5-5']).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 })
    expect(costUsd('claude-opus-5-5', { input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6 })).toBe(5)
    expect(costUsd('claude-sonnet-5-5', { input: 0, output: 1e6, cacheRead: 0, cacheWrite: 1e6 })).toBe(12.5)
  })

  it('names exactly the models it has prices for', () => {
    expect([...PRICED_MODELS].sort()).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5'])
  })

  it('bounds a refusal fallback’s prices at 1.25 times the requested model’s', () => {
    // claude-opus-4-8 at $5 / $25 against Opus 5.5's $4 / $20.
    expect(FALLBACK_PRICE_FACTOR).toBe(1.25)
    expect(PRICES['claude-opus-5-5'].input * FALLBACK_PRICE_FACTOR).toBe(5)
    expect(PRICES['claude-opus-5-5'].output * FALLBACK_PRICE_FACTOR).toBe(25)
  })
})

describe('estimate', () => {
  it('prices one structured call at its model’s rates, its thinking billed as output', () => {
    const e = estimate([planned()], 1, assumptions, [])
    expect(e.rows).toHaveLength(1)
    expect(e.rows[0]).toMatchObject({ setting: 'claude-opus-5-5/medium', inputTokens: 2_750, outputTokens: 1_500 })
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.041, 9)
    expect(e.rows[0].ceilingUsd).toBeCloseTo(0.164, 9)
    expect(e.totalExpectedUsd).toBeCloseTo(0.041, 9)
    expect(e.totalCeilingUsd).toBeCloseTo(0.164, 9)
  })

  it('prices a Sonnet setting at Sonnet’s rates', () => {
    const e = estimate([planned({ setting: 'claude-sonnet-5-5/medium' })], 1, assumptions, [])
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.0205, 9)
  })

  it('multiplies by runs', () => {
    const e = estimate([planned()], 3, assumptions, [])
    expect(e.totalExpectedUsd).toBeCloseTo(0.123, 9)
    expect(e.totalCeilingUsd).toBeCloseTo(0.492, 9)
  })

  it('uses the assumed size for a step capture mode could not reach, and says so', () => {
    const e = estimate([planned({ flow: 'reconcileFacts', promptChars: null })], 1, assumptions, [])
    expect(e.rows[0].inputTokens).toBe(3_000 + 250)
    expect(e.rows[0].assumedInput).toBe(1)
  })

  it('lists every assumption under the figures', () => {
    const text = formatEstimate(estimate([planned()], 1, assumptions, []))
    for (const price of ['$4.00', '$20.00', '$0.20', '$5.00', '$2.00', '$10.00', '$0.10', '$2.50']) expect(text).toContain(price)
    expect(text).toContain('4 characters a token')
    expect(text).toContain('250')
    expect(text).toContain('1,100')
    expect(text).toContain('thinking tokens per call, billed as output: medium 1,000, high 8,000, xhigh 20,000')
    // As `assumptionsFrom` measures it: per invocation, so it errs high; a call that throws counts nothing, so also low.
    expect(text).toContain(
      'output and thinking tokens per call are guesses until a measured run replaces them; a measured mean is per invocation, so retries and correction rounds raise it, while a call that throws records none and lowers it',
    )
    expect(text).not.toContain('lower bound')
  })

  it('adds an image and a schema to a call’s input, and doubles an unguarded flow for the ceiling', () => {
    const e = estimate(
      [planned({ flow: 'profileIngest', promptChars: 4_001, media: { image: 1, pdf: 0 } })],
      1,
      DEFAULT_ASSUMPTIONS,
      [],
    )
    expect(e.rows[0].inputTokens).toBe(1_001 + 250 + 1_100)
    expect(e.rows[0].outputTokens).toBe(2_000 + 3_000)
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.109404, 9)
    expect(e.rows[0].ceilingUsd).toBeCloseTo(0.218808, 9)
  })

  it('adds a PDF to a call’s input', () => {
    const e = estimate([planned({ flow: 'takeHomeDigest', promptChars: 2_000, media: { image: 0, pdf: 1 } })], 1, DEFAULT_ASSUMPTIONS, [])
    expect(e.rows[0].inputTokens).toBe(500 + 250 + 2_000)
    expect(e.rows[0].expectedUsd).toBeCloseTo(0.079, 9)
    expect(e.rows[0].ceilingUsd).toBeCloseTo(0.158, 9)
  })

  it('takes a flow’s thinking override before the effort’s', () => {
    const e = estimate(
      (['medium', 'high', 'xhigh'] as const).map((effort) => planned({ flow: 'coverLetter', setting: `claude-opus-5-5/${effort}` })),
      1,
      DEFAULT_ASSUMPTIONS,
      [],
    )
    expect(e.rows.map((r) => [r.setting, r.outputTokens])).toEqual([
      ['claude-opus-5-5/medium', 900 + 3_000],
      ['claude-opus-5-5/high', 900 + 20_000],
      ['claude-opus-5-5/xhigh', 900 + 40_000],
    ])
  })

  it('refuses a step with neither a captured nor an assumed size', () => {
    expect(() => estimate([planned({ flow: 'answerDraft', promptChars: null })], 1, DEFAULT_ASSUMPTIONS, [])).toThrow(
      /no prompt size/,
    )
  })

  it('refuses a setting whose model it has no prices for', () => {
    expect(() => estimate([planned({ setting: 'claude-opus-4-8/high' })], 1, DEFAULT_ASSUMPTIONS, [])).toThrow(
      'no prices for claude-opus-4-8',
    )
  })

  it('names each flow whose own setting was assumed', () => {
    const e = estimate([planned({ flow: 'reconcileFacts', setting: 'claude-opus-5-5/xhigh', assumedSetting: true })], 1, assumptions, [])
    expect(e.rows[0].assumedSetting).toBe(1)
    expect(e.assumptions).toContain(
      'own setting not captured for reconcileFacts: priced at claude-opus-5-5/xhigh until a measured run says otherwise',
    )
  })

  it('says which cases capture mode skipped, and why', () => {
    const e = estimate([planned()], 1, assumptions, [{ caseId: 'take-home', reason: 'missing /x/brief.txt' }])
    expect(e.assumptions).toContain('case take-home is not priced: capture mode skipped it (missing /x/brief.txt)')
    expect(formatEstimate(e)).toContain('case take-home is not priced')
  })
})

describe('plannedFrom', () => {
  it('reads an own-setting plan’s setting off its captured call, by position within case and flow', () => {
    const cases = [evalCase('process', [{ flow: 'processDigest', count: 2 }])]
    const out = plannedFrom(
      cases,
      capture([
        captured('process', 'processDigest', 'claude-opus-5-5/medium', 100),
        captured('process', 'processDigest', 'claude-sonnet-5-5/high', 200),
      ]),
      ['own'],
    )
    expect(out.map((p) => [p.setting, p.promptChars, p.assumedSetting])).toEqual([
      ['claude-opus-5-5/medium', 100, false],
      ['claude-sonnet-5-5/high', 200, false],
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
      capture([
        captured('process', 'processDigest', 'claude-opus-5-5/medium', 100),
        captured('process', 'processDigest', 'claude-opus-5-5/medium', 200),
      ]),
      ['own'],
    )
    expect(out.filter((p) => p.flow === 'processDigest').map((p) => p.promptChars)).toEqual([100, 200])
  })

  it('reads a flow’s own setting off a call captured in another case', () => {
    const cases = [
      evalCase('one', [{ flow: 'answerDraft', count: 1 }]),
      evalCase('two', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'answerDraft', count: 1 },
      ]),
    ]
    const out = plannedFrom(
      cases,
      capture([captured('one', 'answerDraft', 'claude-opus-5-5/high', 900), captured('two', 'profileIngest', 'claude-opus-5-5/high', 500)]),
      ['own'],
    )
    expect(out.find((p) => p.caseId === 'two' && p.flow === 'answerDraft')).toMatchObject({
      setting: 'claude-opus-5-5/high',
      promptChars: null,
      assumedSetting: false,
    })
  })

  it('takes an own setting from the invocation’s own captured call before another case’s', () => {
    const cases = [evalCase('one', [{ flow: 'answerDraft', count: 1 }]), evalCase('two', [{ flow: 'answerDraft', count: 1 }])]
    const out = plannedFrom(
      cases,
      capture([captured('one', 'answerDraft', 'claude-opus-5-5/medium', 900), captured('two', 'answerDraft', 'claude-opus-5-5/xhigh', 900)]),
      ['own'],
    )
    expect(out.map((p) => [p.caseId, p.setting])).toEqual([
      ['one', 'claude-opus-5-5/medium'],
      ['two', 'claude-opus-5-5/xhigh'],
    ])
  })

  it('plans a flow no captured call reached at Opus xhigh, and says so', () => {
    const cases = [
      evalCase('reconcile', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'reconcileFacts', count: 1 },
      ]),
    ]
    const out = plannedFrom(cases, capture([captured('reconcile', 'profileIngest', 'claude-opus-5-5/high', 400)]), ['own'])
    expect(out[1]).toMatchObject({ flow: 'reconcileFacts', setting: 'claude-opus-5-5/xhigh', promptChars: null, assumedSetting: true })
    expect(estimate(out, 1, DEFAULT_ASSUMPTIONS, []).assumptions).toContain(
      'own setting not captured for reconcileFacts: priced at claude-opus-5-5/xhigh until a measured run says otherwise',
    )
  })

  it('takes no own setting off an invocation that made no call', () => {
    const cases = [evalCase('job', [{ flow: 'jobInterpret', count: 1 }])]
    const silent: Invocation = { ...captured('job', 'jobInterpret', 'none', 0), calls: [] }
    expect(plannedFrom(cases, capture([silent]), ['own'])[0]).toMatchObject({
      setting: 'claude-opus-5-5/xhigh',
      promptChars: null,
      assumedSetting: true,
    })
  })

  it('uses an explicit setting as given', () => {
    const cases = [
      evalCase('reconcile', [
        { flow: 'profileIngest', count: 1 },
        { flow: 'reconcileFacts', count: 1 },
      ]),
    ]
    const out = plannedFrom(cases, capture([captured('reconcile', 'profileIngest', 'claude-opus-5-5/high', 400)]), [OPUS_MEDIUM, OPUS_XHIGH])
    expect(out.map((p) => [p.flow, p.setting, p.assumedSetting])).toEqual([
      ['profileIngest', 'claude-opus-5-5/medium', false],
      ['reconcileFacts', 'claude-opus-5-5/medium', false],
      ['profileIngest', 'claude-opus-5-5/xhigh', false],
      ['reconcileFacts', 'claude-opus-5-5/xhigh', false],
    ])
  })

  it('plans a flow a scoped sweep does not name at its own setting in every pass, and one no captured call reached at Opus xhigh', () => {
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
        captured('process', 'processDigest', 'claude-opus-5-5/medium', 100),
        captured('process', 'processDigest', 'claude-opus-5-5/medium', 200),
        captured('reconcile', 'profileIngest', 'claude-opus-5-5/high', 400),
      ]),
      [OPUS_MEDIUM, { model: 'claude-sonnet-5-5', effort: 'high' }],
      ['processSynthesize', 'profileIngest'],
    )
    expect(out.map((p) => [p.flow, p.setting, p.assumedSetting])).toEqual([
      ['processDigest', 'claude-opus-5-5/medium', false],
      ['processDigest', 'claude-opus-5-5/medium', false],
      ['processSynthesize', 'claude-opus-5-5/medium', false],
      ['processDigest', 'claude-opus-5-5/medium', false],
      ['processDigest', 'claude-opus-5-5/medium', false],
      ['processSynthesize', 'claude-sonnet-5-5/high', false],
      ['profileIngest', 'claude-opus-5-5/medium', false],
      ['reconcileFacts', 'claude-opus-5-5/xhigh', true],
      ['profileIngest', 'claude-sonnet-5-5/high', false],
      ['reconcileFacts', 'claude-opus-5-5/xhigh', true],
    ])
  })

  it('does not plan a case capture mode skipped', () => {
    const cases = [evalCase('job', [{ flow: 'jobInterpret', count: 1 }]), evalCase('take-home', [{ flow: 'takeHomeDigest', count: 2 }])]
    const out = plannedFrom(
      cases,
      capture([captured('job', 'jobInterpret', 'claude-opus-5-5/high', 800)], [{ caseId: 'take-home', reason: 'missing /x/brief.txt' }]),
      ['own'],
    )
    expect(out.map((p) => p.caseId)).toEqual(['job'])
  })

  it('refuses a capture with more invocations of a flow than the case’s plan counts', () => {
    const mock = [evalCase('mock', [{ flow: 'mockTurn', count: 1 }])]
    const turn = (flow: FlowName, chars: number) => captured('mock', flow, 'claude-opus-5-5/medium', chars)
    expect(() => plannedFrom(mock, capture([turn('mockTurn', 10), turn('mockTurn', 20)]), ['own'])).toThrow(
      'case mock: capture made 2 mockTurn invocations but its plan counts 1',
    )
    expect(() => plannedFrom(mock, capture([turn('mockDebrief', 10)]), ['own'])).toThrow(
      'case mock: capture made 1 mockDebrief invocations but its plan counts 0',
    )
  })
})

describe('assumptionsFrom', () => {
  it('replaces both guesses with a measured run’s mean output, for the setting it was measured at', () => {
    const a = assumptionsFrom(results({ answerDraft: { 'claude-opus-5-5/high': metrics(3, output(9_000)) } }))
    expect(a.measuredOutput.answerDraft).toEqual({ 'claude-opus-5-5/high': 9_000 })
    const e = estimate([planned({ setting: 'claude-opus-5-5/high' }), planned({ setting: 'claude-opus-5-5/medium' })], 1, a, [])
    expect(e.rows.map((r) => [r.setting, r.outputTokens])).toEqual([
      ['claude-opus-5-5/high', 9_000],
      ['claude-opus-5-5/medium', 400 + 3_000],
    ])
    expect(e.assumptions).toContain('measured output per call, answer and thinking together: answerDraft claude-opus-5-5/high 9,000')
  })

  it('keeps a setting’s guesses when every measured call threw', () => {
    const refused = (run: number): Invocation => ({
      caseId: 'letter',
      flow: 'coverLetter',
      setting: 'claude-opus-5-5/high',
      run,
      calls: [
        call('claude-opus-5-5/high', 9_000, { outcome: 'transient' }),
        call('claude-opus-5-5/high', 9_000, { role: 'transient-retry', outcome: 'transient' }),
      ],
      refused: 'transport',
      corrected: false,
      seconds: 3,
      dropped: {},
    })
    const a = assumptionsFrom(results({ coverLetter: { 'claude-opus-5-5/high': aggregate([refused(1), refused(2), refused(3)], true) } }))
    expect(a.measuredOutput.coverLetter).toBeUndefined()
    expect(estimate([planned({ flow: 'coverLetter', setting: 'claude-opus-5-5/high' })], 1, a, []).rows[0].outputTokens).toBe(900 + 20_000)
  })

  it('ignores a setting with no invocations, so the figure stays a number', () => {
    const a = assumptionsFrom(
      results({
        answerDraft: {
          'claude-opus-5-5/medium': aggregate([], true),
          'claude-opus-5-5/high': metrics(3, output(700)),
        },
      }),
    )
    expect(a.measuredOutput.answerDraft).toEqual({ 'claude-opus-5-5/high': 700 })
    const e = estimate([planned({ setting: 'claude-opus-5-5/medium' })], 1, a, [])
    expect(Number.isFinite(e.totalCeilingUsd)).toBe(true)
  })
})
