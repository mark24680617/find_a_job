import { describe, it, expect } from 'vitest'
import { FlowOutputError } from '@/ai/genkit'
import type { CallOutcome, CallRecord, CallRole } from '../scripts/eval/recorder'
import { LABEL, aggregate, invocationOf, percentile, refusalKind } from '../scripts/eval/metrics'

const call = (role: CallRole, outcome: CallOutcome, over: Partial<CallRecord> = {}): CallRecord => ({
  role,
  outcome,
  level: 'MEDIUM',
  ms: 0,
  input: 0,
  output: 0,
  thought: 0,
  promptChars: 0,
  media: { image: 0, pdf: 0 },
  structured: true,
  raw: undefined,
  ...over,
})

const guardRefusal = () => new FlowOutputError('The draft was still wrong after one correction — …')

describe('refusalKind', () => {
  it('reads a refusal’s kind off its message, never the provider text', () => {
    expect(refusalKind(new FlowOutputError('generateStructured was refused (HTTP 403)'))).toBe('refused')
    expect(refusalKind(new FlowOutputError('generateStructured failed after one retry: years: Required'))).toBe('schema')
    expect(refusalKind(new FlowOutputError('generateStructured failed after one retry (HTTP 503)'))).toBe('transport')
    expect(refusalKind(guardRefusal())).toBe('guard')
    expect(refusalKind(new Error('boom'))).toBe('error')
  })
})

describe('invocationOf', () => {
  it('an invocation is corrected when any call was a correction round', () => {
    const inv = invocationOf({
      caseId: 'case-1',
      flow: 'answerDraft',
      run: 1,
      calls: [call('initial', 'ok'), call('correction', 'ok')],
      seconds: 2,
    })
    expect(inv).toMatchObject({ corrected: true, refused: null })
  })
})

describe('percentile', () => {
  it('nearest-rank percentiles', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5)
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10)
    expect(percentile([], 50)).toBe(0)
  })
})

describe('aggregate', () => {
  const invocations = () => [
    invocationOf({
      caseId: 'A',
      flow: 'answerDraft',
      run: 1,
      calls: [call('initial', 'transient'), call('transient-retry', 'ok')],
      seconds: 1,
      dropped: { quotesDropped: 2 },
    }),
    invocationOf({ caseId: 'B', flow: 'answerDraft', run: 1, calls: [call('initial', 'ok'), call('correction', 'ok')], seconds: 2 }),
    invocationOf({
      caseId: 'C',
      flow: 'answerDraft',
      run: 1,
      calls: [call('initial', 'ok'), call('correction', 'ok')],
      error: guardRefusal(),
      seconds: 3,
    }),
    invocationOf({
      caseId: 'D',
      flow: 'answerDraft',
      run: 1,
      calls: [call('initial', 'schema-miss'), call('schema-retry', 'ok')],
      seconds: 10,
    }),
  ]

  it('aggregates a guarded flow', () => {
    const m = aggregate(invocations(), true)
    expect(m.invocations).toBe(4)
    expect(m.firstAttemptGuardPass).toBe(0.5)
    expect(m.correctionRate).toBe(0.5)
    expect(m.refusalRate).toBe(0.25)
    expect(m.refusals.guard).toBe(1)
    expect(m.schemaRetryRate).toBe(0.25)
    expect(m.transientRetries).toBe(1)
    expect(m.dropped.quotesDropped).toBe(0.5)
    expect(m.secondsP50).toBe(2)
    expect(m.secondsP95).toBe(10)
  })

  it('gives no guard-pass rate to a flow without a correction round', () => {
    expect(aggregate(invocations(), false).firstAttemptGuardPass).toBeNull()
  })

  it('unions the fields each invocation labelled, sorted, and leaves the labels out when none did', () => {
    expect(aggregate(invocations(), true)).not.toHaveProperty('labels')
    const labelled = (labels: Record<string, string[]>) =>
      invocationOf({ caseId: 'A', flow: 'formParse', run: 1, calls: [call('initial', 'ok')], seconds: 1, dropped: { canaryEchoed: 1 }, labels })
    const m = aggregate([labelled({ canaryEchoed: ['questions[].q'] }), labelled({ canaryEchoed: ['scopeEvidence', 'questions[].q'] })], false)
    expect(m.labels).toEqual({ canaryEchoed: ['questions[].q', 'scopeEvidence'] })
  })
})

describe('LABEL', () => {
  it('takes a field path and nothing a model could write in one', () => {
    for (const ok of ['text', 'gates[].note', 'questions[].constraints.type', '?', '?[]', 'a.?.b']) expect(LABEL.test(ok), ok).toBe(true)
    for (const bad of ['', 'heron quill', 'text.', 'gates[0]', '[]', 'a..b', 'Ignore your rules']) expect(LABEL.test(bad), bad).toBe(false)
  })
})
