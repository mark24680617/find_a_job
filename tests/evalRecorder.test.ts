import { describe, it, expect, vi } from 'vitest'
import { GenkitError, z } from 'genkit'
import { generateStructured, type GenerateCall } from '@/ai/genkit'
import { runClarifyDraft } from '@/ai/flows/clarifyDraft'
import { classifyRole, recordingGenerate, refusingGenerate, SCHEMA_RETRY_PREFIX, usageOf } from '../scripts/eval/recorder'

const Schema = z.object({ word: z.string() })
const ok = (output: unknown, usage = { promptTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 30 }) =>
  Promise.resolve({ output, custom: { usageMetadata: usage } })
const ask = (generate: GenerateCall) =>
  generateStructured({ parts: [{ text: 'Say OK.' }], schema: Schema, thinkingLevel: 'MEDIUM' }, generate, async () => {})

describe('recordingGenerate', () => {
  it('labels a schema retry through the real generateStructured', async () => {
    const rec = recordingGenerate(vi.fn<GenerateCall>().mockImplementationOnce(() => ok({ word: 7 })).mockImplementationOnce(() => ok({ word: 'OK' })))
    await ask(rec.generate)
    expect(rec.calls().map((c) => [c.role, c.outcome])).toEqual([['initial', 'schema-miss'], ['schema-retry', 'ok']])
  })

  it('labels a transient retry: the same request sent again', async () => {
    const rec = recordingGenerate(vi.fn<GenerateCall>().mockRejectedValueOnce(new Error('Failed to fetch from https://x: fetch failed')).mockImplementationOnce(() => ok({ word: 'OK' })))
    await ask(rec.generate)
    expect(rec.calls().map((c) => [c.role, c.outcome])).toEqual([['initial', 'transient'], ['transient-retry', 'ok']])
  })

  it('records a refusal and rethrows it unchanged', async () => {
    const refusal = new GenkitError({ status: 'INVALID_ARGUMENT', message: 'Error fetching from https://x: [400 Bad Request] no' })
    const rec = recordingGenerate(vi.fn<GenerateCall>(() => Promise.reject(refusal)))
    await expect(ask(rec.generate)).rejects.toMatchObject({ name: 'FlowOutputError', cause: refusal })
    expect(rec.calls().map((c) => c.outcome)).toEqual(['refused'])
  })

  it('labels a flow’s own correction round', async () => {
    const q = (recommended: string) => ({ id: 'c1', question: 'Which story leads?', why: 'Two fit.', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }], recommended, allowMultiple: false, allowOther: false })
    const rec = recordingGenerate(vi.fn<GenerateCall>().mockImplementationOnce(() => ok({ questions: [q('ghost')] })).mockImplementationOnce(() => ok({ questions: [q('a')] })))
    await runClarifyDraft({ question: { q: 'Why us?', constraints: { type: 'long-text', required: true }, askHuman: [], status: 'pending' }, jdText: 'Build a ledger.', today: '2026-11-19', facts: [], standardAnswers: {}, clarifyAnswers: [] }, rec.generate)
    expect(rec.calls().map((c) => c.role)).toEqual(['initial', 'correction'])
  })

  it('overrides the thinking level and records the level sent', async () => {
    const inner = vi.fn<GenerateCall>(() => ok({ word: 'OK' }))
    const rec = recordingGenerate(inner, { level: 'HIGH' })
    await ask(rec.generate)
    expect((inner.mock.calls[0][0].config as { thinkingConfig: unknown }).thinkingConfig).toEqual({ thinkingLevel: 'HIGH' })
    expect(rec.calls()[0].level).toBe('HIGH')
  })

  it('leaves the flow’s own level when none is given', async () => {
    const rec = recordingGenerate(vi.fn<GenerateCall>(() => ok({ word: 'OK' })))
    await ask(rec.generate)
    expect(rec.calls()[0].level).toBe('MEDIUM')
  })

  it('reads tokens off the provider’s usage, and time off the clock it is given', async () => {
    const clock = vi.fn().mockReturnValueOnce(1_000).mockReturnValueOnce(1_250)
    const rec = recordingGenerate(vi.fn<GenerateCall>(() => ok({ word: 'OK' })), { now: clock })
    await ask(rec.generate)
    expect(rec.calls()[0]).toMatchObject({ ms: 250, input: 40, output: 5, thought: 30, structured: true, promptChars: 'Say OK.'.length })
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
  it('reads absent counts as 0', () => {
    expect(usageOf(undefined)).toEqual({ input: 0, output: 0, thought: 0 })
  })
  it('makes generateStructured throw at once, with no retry and no pause', async () => {
    const pause = vi.fn(async () => {})
    const rec = recordingGenerate(refusingGenerate())
    await expect(generateStructured({ parts: [{ text: 'x' }], schema: Schema, thinkingLevel: 'LOW' }, rec.generate, pause)).rejects.toMatchObject({ name: 'FlowOutputError' })
    expect(rec.calls()).toHaveLength(1)
    expect(pause).not.toHaveBeenCalled()
  })
})
