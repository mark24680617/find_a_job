import { describe, it, expect, vi } from 'vitest'
import { z } from 'genkit'
import { ModelStop } from '@/ai/claude'
import { generateStructured, type ModelResponse, type StructuredCall } from '@/ai/model'
import { runClarifyDraft } from '@/ai/flows/clarifyDraft'
import { classifyRole, recordingGenerate, refusingGenerate, SCHEMA_RETRY_PREFIX, usageOf } from '../scripts/eval/recorder'
import { answer } from './fixtures/modelAnswer'

const Schema = z.object({ word: z.string() })
const ok = (output: unknown, usage: ModelResponse['usage'] = { input: 40, output: 5, cacheRead: 3, cacheWrite: 2 }) =>
  Promise.resolve(answer(output, { usage }))
const ask = (generate: StructuredCall) =>
  generateStructured(
    { parts: [{ text: 'Say OK.' }], schema: Schema, setting: { model: 'claude-opus-5-5', effort: 'high' } },
    generate,
    async () => {},
  )

describe('recordingGenerate', () => {
  it('labels a schema retry through the real generateStructured', async () => {
    const rec = recordingGenerate(vi.fn<StructuredCall>().mockImplementationOnce(() => ok({ word: 7 })).mockImplementationOnce(() => ok({ word: 'OK' })))
    await ask(rec.generate)
    expect(rec.calls().map((c) => [c.role, c.outcome])).toEqual([['initial', 'schema-miss'], ['schema-retry', 'ok']])
  })

  it('labels a transient retry: the same request sent again', async () => {
    const rec = recordingGenerate(vi.fn<StructuredCall>().mockRejectedValueOnce(new Error('Connection error.')).mockImplementationOnce(() => ok({ word: 'OK' })))
    await ask(rec.generate)
    expect(rec.calls().map((c) => [c.role, c.outcome])).toEqual([['initial', 'transient'], ['transient-retry', 'ok']])
  })

  it('records a refusal and rethrows it unchanged', async () => {
    const refusal = new ModelStop('refusal')
    const rec = recordingGenerate(vi.fn<StructuredCall>(() => Promise.reject(refusal)))
    await expect(ask(rec.generate)).rejects.toMatchObject({ name: 'FlowOutputError', cause: refusal })
    expect(rec.calls().map((c) => c.outcome)).toEqual(['refused'])
  })

  it('labels a flow’s own correction round', async () => {
    const q = (recommended: string) => ({ id: 'c1', question: 'Which story leads?', why: 'Two fit.', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], recommended, allowMultiple: false, allowOther: false })
    const rec = recordingGenerate(vi.fn<StructuredCall>().mockImplementationOnce(() => ok({ questions: [q('ghost')] })).mockImplementationOnce(() => ok({ questions: [q('a')] })))
    await runClarifyDraft({ question: { q: 'Why us?', constraints: { type: 'long-text', required: true }, askHuman: [], status: 'pending' }, jdText: 'Build a ledger.', today: '2026-11-19', facts: [], standardAnswers: {}, clarifyAnswers: [] }, rec.generate)
    expect(rec.calls().map((c) => c.role)).toEqual(['initial', 'correction'])
  })

  it('overrides the setting and records the setting sent', async () => {
    const inner = vi.fn<StructuredCall>(() => ok({ word: 'OK' }))
    const rec = recordingGenerate(inner, { setting: { model: 'claude-opus-5-5', effort: 'xhigh' } })
    await ask(rec.generate)
    expect(inner.mock.calls[0][0].setting).toEqual({ model: 'claude-opus-5-5', effort: 'xhigh' })
    expect(rec.calls()[0].setting).toBe('claude-opus-5-5/xhigh')
  })

  it('leaves the flow’s own setting when none is given', async () => {
    const inner = vi.fn<StructuredCall>(() => ok({ word: 'OK' }))
    const rec = recordingGenerate(inner)
    await ask(rec.generate)
    expect(inner.mock.calls[0][0].setting).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
    expect(rec.calls()[0].setting).toBe('claude-opus-5-5/high')
  })

  it('reads tokens off the response’s usage, and time off the clock it is given', async () => {
    const clock = vi.fn().mockReturnValueOnce(1_000).mockReturnValueOnce(1_250)
    const rec = recordingGenerate(vi.fn<StructuredCall>(() => ok({ word: 'OK' })), { now: clock })
    await ask(rec.generate)
    expect(rec.calls()[0]).toMatchObject({
      ms: 250,
      input: 40,
      output: 5,
      cacheRead: 3,
      cacheWrite: 2,
      model: 'claude-opus-5-5',
      promptChars: 'Say OK.'.length,
    })
    expect(rec.calls()[0]).not.toHaveProperty('thought')
    expect(rec.calls()[0]).not.toHaveProperty('structured')
  })

  it('records the model that served the answer: the fallback’s when the fallback ran', async () => {
    const rec = recordingGenerate(vi.fn<StructuredCall>(() => Promise.resolve(answer({ word: 'OK' }, { model: 'claude-opus-4-8' }))))
    await ask(rec.generate)
    expect(rec.calls()[0]).toMatchObject({ setting: 'claude-opus-5-5/high', model: 'claude-opus-4-8' })
  })

  it('records no tokens for a call that threw', async () => {
    const rec = recordingGenerate(vi.fn<StructuredCall>(() => Promise.reject(new ModelStop('refusal'))))
    await expect(ask(rec.generate)).rejects.toMatchObject({ name: 'FlowOutputError' })
    expect(rec.calls()[0]).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, model: null })
  })
})

describe('classifyRole', () => {
  const a = [{ text: 'A' }]
  it('reads a schema retry of a correction as a schema retry', () => {
    expect(classifyRole([...a, { text: 'Your previous answer was rejected.' }, { text: `${SCHEMA_RETRY_PREFIX}\n…` }], [a, [...a, { text: 'Your previous answer was rejected.' }]])).toBe('schema-retry')
  })
  it('reads a transient retry of a correction as a transient retry', () => {
    const c = [...a, { text: 'Your previous answer was rejected.' }]
    expect(classifyRole(c, [a, c])).toBe('transient-retry')
  })
})

describe('usageOf and refusingGenerate', () => {
  it('reads the four counts off a response', () => {
    const usage = { input: 1_200, output: 340, cacheRead: 0, cacheWrite: 0 }
    expect(usageOf(answer({ word: 'OK' }, { usage }))).toEqual(usage)
  })
  it('makes generateStructured throw a refusal at once, with no retry and no pause', async () => {
    const pause = vi.fn(async () => {})
    const rec = recordingGenerate(refusingGenerate())
    await expect(
      generateStructured({ parts: [{ text: 'x' }], schema: Schema, setting: { model: 'claude-opus-5-5', effort: 'medium' } }, rec.generate, pause),
    ).rejects.toMatchObject({ name: 'FlowOutputError', message: 'generateStructured was refused (refusal)' })
    expect(rec.calls()).toHaveLength(1)
    expect(rec.calls()[0].outcome).toBe('refused')
    expect(pause).not.toHaveBeenCalled()
  })
})
