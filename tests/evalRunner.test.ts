import { describe, it, expect, vi } from 'vitest'
import { GenkitError, z } from 'genkit'
import { generateStructured, type GenerateCall } from '@/ai/genkit'
import { caseErrorLabel, runCases, type EvalCase, type InvokeOptions } from '../scripts/eval/runner'

const Schema = z.object({ word: z.string() })
const sayOk = (generate: GenerateCall) =>
  generateStructured({ parts: [{ text: 'Say OK.' }], schema: Schema, thinkingLevel: 'LOW' }, generate, async () => {})
const answer = () =>
  Promise.resolve({ output: { word: 'OK' }, custom: { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 5 } } })
const refusal = () =>
  Promise.reject(new GenkitError({ status: 'INVALID_ARGUMENT', message: 'Error fetching from https://x: [400 Bad Request] no' }))
const oneStep = (id: string, opts: Partial<InvokeOptions<{ word: string }>> = {}, requires: URL[] = []): EvalCase => ({
  id,
  requires,
  plan: [{ flow: 'jobInterpret', count: 1 }],
  judged: opts.judge ? ['jobInterpret'] : [],
  run: async (ctx) => {
    await ctx.invoke({ flow: 'jobInterpret', ...opts }, sayOk)
  },
})
const levelSent = (options: Parameters<GenerateCall>[0]) =>
  (options.config as { thinkingConfig: { thinkingLevel: string } }).thinkingConfig.thinkingLevel

describe('runCases', () => {
  it('runs every case at every level, runs times', async () => {
    const inner = vi.fn<GenerateCall>(answer)
    const out = await runCases([oneStep('A'), oneStep('B')], { inner, levels: ['LOW', 'HIGH'], runs: 3, model: 'test' })
    expect(out.invocations).toHaveLength(12)
    expect(out.invocations.filter((i) => i.level === 'HIGH')).toHaveLength(6)
    expect(inner.mock.calls.filter(([options]) => levelSent(options) === 'HIGH')).toHaveLength(6)
  })

  it('skips a case whose input file is missing, and calls nothing for it', async () => {
    const inner = vi.fn<GenerateCall>(answer)
    const out = await runCases([oneStep('gone', {}, [new URL('file:///nowhere/x.txt')])], { inner, levels: ['LOW', 'HIGH'], runs: 2, model: 'test' })
    expect(out.skipped).toEqual([{ caseId: 'gone', reason: 'missing /nowhere/x.txt' }])
    expect(out.invocations).toEqual([])
    expect(inner).not.toHaveBeenCalled()
  })

  it('stops a chain when a step throws, and records the throw', async () => {
    const chain: EvalCase = {
      id: 'chain',
      requires: [],
      plan: [{ flow: 'jobInterpret', count: 1 }, { flow: 'answerDraft', count: 1 }],
      judged: [],
      run: async (ctx) => {
        const first = await ctx.invoke({ flow: 'jobInterpret' }, sayOk)
        if (first === undefined) return
        await ctx.invoke({ flow: 'answerDraft' }, sayOk)
      },
    }
    const out = await runCases([chain], { inner: vi.fn<GenerateCall>(refusal), levels: ['own'], runs: 1, model: 'test' })
    expect(out.invocations).toHaveLength(1)
    expect(out.invocations[0]).toMatchObject({ flow: 'jobInterpret', refused: 'refused' })
  })

  it('counts the pause before a transient retry in the invocation’s seconds', async () => {
    const now = vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(3_000)
    const inner = vi.fn<GenerateCall>().mockRejectedValueOnce(new Error('Failed to fetch from https://x: fetch failed')).mockImplementationOnce(answer)
    const out = await runCases([oneStep('A')], { inner, levels: ['own'], runs: 1, model: 'test', now })
    expect(out.invocations[0].seconds).toBe(3)
    expect(out.invocations[0].calls.map((c) => c.role)).toEqual(['initial', 'transient-retry'])
  })

  it('collects a judged output only when the flow resolved', async () => {
    const resolved = await runCases([oneStep('A', { judge: true })], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'gemini-test' })
    expect(resolved.judged).toHaveLength(1)
    expect(resolved.judged[0]).toMatchObject({ caseId: 'A', flow: 'jobInterpret', model: 'gemini-test', output: { word: 'OK' } })
    const refused = await runCases([oneStep('A', { judge: true })], { inner: vi.fn<GenerateCall>(refusal), levels: ['own'], runs: 1, model: 'gemini-test' })
    expect(refused.judged).toEqual([])
  })

  it('keeps a read invocation’s answers whether or not the flow resolved', async () => {
    const resolved = await runCases([oneStep('A', { read: true })], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'gemini-test' })
    expect(resolved.read).toEqual([
      {
        caseId: 'A',
        flow: 'jobInterpret',
        level: resolved.invocations[0].level,
        run: 1,
        model: 'gemini-test',
        output: { answers: [{ role: 'initial', answer: { word: 'OK' } }], value: { word: 'OK' } },
      },
    ])
    expect(resolved.judged).toEqual([])
    const refused = await runCases([oneStep('A', { read: true })], { inner: vi.fn<GenerateCall>(refusal), levels: ['own'], runs: 1, model: 'gemini-test' })
    expect(refused.read).toHaveLength(1)
    expect(refused.read[0].output).toEqual({ answers: [], refused: true })
    const unread = await runCases([oneStep('A')], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'gemini-test' })
    expect(unread.read).toEqual([])
  })

  it('keeps what observe counted', async () => {
    const out = await runCases([oneStep('A', { observe: () => ({ quotesDropped: 2 }) })], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'test' })
    expect(out.invocations[0].dropped).toEqual({ quotesDropped: 2 })
  })

  it('reads the calls of a refused invocation too, with observeCalls, and the value only when there is one', async () => {
    const observeCalls = vi.fn(() => ({ counts: { canaryEchoed: 1 }, labels: { canaryEchoed: ['word'] } }))
    const observe = vi.fn(() => ({ quotesDropped: 2 }))
    const refused = await runCases([oneStep('A', { observe, observeCalls })], { inner: vi.fn<GenerateCall>(refusal), levels: ['own'], runs: 1, model: 'test' })
    expect(refused.invocations[0]).toMatchObject({ refused: 'refused', dropped: { canaryEchoed: 1 }, labels: { canaryEchoed: ['word'] } })
    expect(observe).not.toHaveBeenCalled()
    const resolved = await runCases([oneStep('A', { observe, observeCalls })], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'test' })
    expect(resolved.invocations[0]).toMatchObject({ refused: null, dropped: { canaryEchoed: 1, quotesDropped: 2 }, labels: { canaryEchoed: ['word'] } })
  })
})

const twoSteps = (id: string, between: () => void = () => {}): EvalCase => ({
  id,
  requires: [],
  plan: [{ flow: 'jobInterpret', count: 1 }, { flow: 'answerDraft', count: 1 }],
  judged: [],
  run: async (ctx) => {
    await ctx.invoke({ flow: 'jobInterpret' }, sayOk)
    between()
    await ctx.invoke({ flow: 'answerDraft' }, sayOk)
  },
})
const unreadable = () =>
  Object.defineProperty(new Error('x'), 'message', {
    get() {
      throw new Error('getter boom')
    },
  })

describe('runCases survives a case’s own failure', () => {
  it('keeps the steps before a throw in the case’s own code, lists the run as failed, and runs the next case', async () => {
    const breaks = twoSteps('breaks', () => {
      throw new TypeError("Cannot read properties of undefined (reading 'facts')")
    })
    const out = await runCases([breaks, oneStep('next')], { inner: vi.fn<GenerateCall>(answer), levels: ['LOW'], runs: 1, model: 'test' })
    expect(out.invocations.map((i) => [i.caseId, i.flow, i.refused])).toEqual([
      ['breaks', 'jobInterpret', null],
      ['next', 'jobInterpret', null],
    ])
    expect(out.failed).toEqual([
      { caseId: 'breaks', level: 'LOW', run: 1, error: "TypeError: Cannot read properties of undefined (reading 'facts')" },
    ])
  })

  it('records an invocation whose observer throws, with no drops and no judged output, and lists its run as failed', async () => {
    const observe = () => {
      throw new TypeError("Cannot read properties of null (reading 'length')")
    }
    const out = await runCases([oneStep('A', { judge: true, observe })], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'test' })
    expect(out.invocations).toHaveLength(1)
    expect(out.invocations[0]).toMatchObject({ caseId: 'A', flow: 'jobInterpret', refused: null, dropped: {} })
    expect(out.invocations[0].calls.map((c) => c.role)).toEqual(['initial'])
    expect(out.judged).toEqual([])
    expect(out.failed).toEqual([{ caseId: 'A', level: 'own', run: 1, error: "TypeError: Cannot read properties of null (reading 'length')" }])
  })

  it('records a refused invocation whose calls observer throws as refused, with no drops, and lists its run as failed', async () => {
    const observeCalls = () => {
      throw new TypeError('observer')
    }
    const out = await runCases([oneStep('A', { observeCalls })], { inner: vi.fn<GenerateCall>(refusal), levels: ['own'], runs: 1, model: 'test' })
    expect(out.invocations).toHaveLength(1)
    expect(out.invocations[0]).toMatchObject({ refused: 'refused', dropped: {} })
    expect(out.failed).toEqual([{ caseId: 'A', level: 'own', run: 1, error: 'TypeError: observer' }])
  })

  it('calls onInvocation once per invocation, in order, as each is recorded', async () => {
    const seen: string[] = []
    let seenAfterFirst = -1
    const inner = vi.fn<GenerateCall>().mockImplementationOnce(refusal).mockImplementation(answer)
    const out = await runCases([twoSteps('two', () => { seenAfterFirst = seen.length }), oneStep('B')], {
      inner,
      levels: ['own'],
      runs: 1,
      model: 'test',
      onInvocation: (i) => seen.push(`${i.caseId}/${i.flow}/${i.refused ?? 'ok'}`),
    })
    expect(seen).toEqual(['two/jobInterpret/refused', 'two/answerDraft/ok', 'B/jobInterpret/ok'])
    expect(seenAfterFirst).toBe(1)
    expect(seen).toHaveLength(out.invocations.length)
  })

  it('reports no failures for a clean run', async () => {
    const out = await runCases([oneStep('A')], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 2, model: 'test' })
    expect(out.failed).toEqual([])
  })

  it('gives each invocation a recorder of its own', async () => {
    // A shared recorder would read the second step's identical prompt as a transient retry.
    const out = await runCases([twoSteps('two')], { inner: vi.fn<GenerateCall>(answer), levels: ['own'], runs: 1, model: 'test' })
    expect(out.invocations.map((i) => i.calls.map((c) => c.role))).toEqual([['initial'], ['initial']])
  })

  it('labels a thrown value by name and message only, cut to 200 characters', () => {
    const long = Object.assign(new Error('x'.repeat(300)), { cause: 'SECRET' })
    expect(caseErrorLabel(long)).toBe(`Error: ${'x'.repeat(193)}`)
    expect(caseErrorLabel(long)).not.toContain('SECRET')
    expect(caseErrorLabel('model text')).toBe('thrown string')
  })

  it('labels a failure on one line, its line breaks flattened to spaces', () => {
    expect(caseErrorLabel(new Error('one\r\ntwo\nthree\rfour'))).toBe('Error: one  two three four')
  })

  it('labels an Error as name: message, and any other value by its type alone', () => {
    expect(caseErrorLabel(new Error('m'))).toBe('Error: m')
    expect(caseErrorLabel({ message: 'model text' })).toBe('thrown object')
    expect(caseErrorLabel('model text')).toBe('thrown string')
  })

  it('labels an error whose message cannot be read by its type, without throwing', () => {
    expect(caseErrorLabel(unreadable())).toBe('thrown object')
  })

  it('keeps the invocations and the next case when the thrown error cannot be labelled', async () => {
    const out = await runCases([twoSteps('breaks', () => { throw unreadable() }), oneStep('next')], {
      inner: vi.fn<GenerateCall>(answer),
      levels: ['own'],
      runs: 1,
      model: 'test',
    })
    expect(out.invocations.map((i) => [i.caseId, i.flow])).toEqual([
      ['breaks', 'jobInterpret'],
      ['next', 'jobInterpret'],
    ])
    expect(out.failed).toEqual([{ caseId: 'breaks', level: 'own', run: 1, error: 'thrown object' }])
  })

  it('goes on to the next run and the next level after a run fails', async () => {
    const breaks = twoSteps('breaks', () => {
      throw new RangeError('step')
    })
    const out = await runCases([breaks], { inner: vi.fn<GenerateCall>(answer), levels: ['own', 'LOW'], runs: 2, model: 'test' })
    expect(out.invocations.map((i) => [i.flow, i.run])).toEqual([
      ['jobInterpret', 1],
      ['jobInterpret', 2],
      ['jobInterpret', 1],
      ['jobInterpret', 2],
    ])
    expect(out.failed).toEqual([
      { caseId: 'breaks', level: 'own', run: 1, error: 'RangeError: step' },
      { caseId: 'breaks', level: 'own', run: 2, error: 'RangeError: step' },
      { caseId: 'breaks', level: 'LOW', run: 1, error: 'RangeError: step' },
      { caseId: 'breaks', level: 'LOW', run: 2, error: 'RangeError: step' },
    ])
  })

  it('calls onInvocation for an invocation whose observer throws', async () => {
    const seen: string[] = []
    const observe = () => {
      throw new TypeError('observer')
    }
    const out = await runCases([oneStep('A', { observe })], {
      inner: vi.fn<GenerateCall>(answer),
      levels: ['own'],
      runs: 1,
      model: 'test',
      onInvocation: (i) => seen.push(`${i.caseId}/${i.flow}/${i.refused ?? 'ok'}`),
    })
    expect(seen).toEqual(['A/jobInterpret/ok'])
    expect(out.failed).toHaveLength(1)
  })
})
