import { describe, it, expect } from 'vitest'
import { z } from 'genkit'
import { NotSent } from '@/ai/claude'
import { FlowOutputError, generateStructured } from '@/ai/model'
import type { CallOutcome, CallRecord, CallRole } from '../scripts/eval/recorder'
import { LABEL, aggregate, invocationOf, percentile, refusalKind } from '../scripts/eval/metrics'

const call = (role: CallRole, outcome: CallOutcome, over: Partial<CallRecord> = {}): CallRecord => ({
  role,
  outcome,
  setting: 'claude-opus-5-5/high',
  ms: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  promptChars: 0,
  media: { image: 0, pdf: 0 },
  model: 'claude-opus-5-5',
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

  it('reads a call the adapter would not send as refused, not as a transport failure', async () => {
    const setting = { model: 'claude-opus-5-5', effort: 'high' } as const
    const notSent = async () => {
      throw new NotSent('ANTHROPIC_API_KEY is not set')
    }
    const error = await generateStructured({ parts: [{ text: 'x' }], schema: z.object({}), setting }, notSent, async () => {}).catch(
      (e: unknown) => e,
    )
    expect(refusalKind(error)).toBe('refused')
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

  it('an invocation’s setting is its first call’s, and none when it made no call', () => {
    const first = call('initial', 'ok', { setting: 'claude-sonnet-5-5/medium' })
    expect(invocationOf({ caseId: 'A', flow: 'mockTurn', run: 1, calls: [first, call('correction', 'ok')], seconds: 1 }).setting).toBe(
      'claude-sonnet-5-5/medium',
    )
    expect(invocationOf({ caseId: 'A', flow: 'mockTurn', run: 1, calls: [], seconds: 0 }).setting).toBe('none')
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

  it('counts every call a model other than the one asked for served, and means the four token counts', () => {
    const asked = call('initial', 'ok', { input: 100, output: 40, cacheRead: 10, cacheWrite: 6 })
    const rescued = call('initial', 'ok', { model: 'claude-opus-4-8', input: 100, output: 60 })
    const thrown = call('initial', 'refused', { model: null })
    const m = aggregate(
      [
        invocationOf({ caseId: 'A', flow: 'answerDraft', run: 1, calls: [asked, rescued], seconds: 1 }),
        invocationOf({ caseId: 'B', flow: 'answerDraft', run: 1, calls: [thrown], error: guardRefusal(), seconds: 1 }),
      ],
      true,
    )
    expect(m.fallbackServed).toBe(1)
    expect(m.tokens).toEqual({ input: 100, output: 50, cacheRead: 5, cacheWrite: 3 })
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
