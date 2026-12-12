import { describe, it, expect, vi } from 'vitest'
import { runProfileIngest } from '@/ai/flows/profileIngest'
import { FlowOutputError, type StructuredCall } from '@/ai/model'
import { STANDARD_KEYS } from '@/ai/prompts/profileIngest'
import { ProfileIngestOutSchema, ProfileIngestWireSchema } from '@/ai/schemas'
import { answer } from './fixtures/modelAnswer'

// The model call is injected, so this exercises the real prompt, the real schema and the
// real retry — everything except the network.

/** The eight standard answers, each stated or `UNKNOWN`, as the wire schema requires them. */
const eightKeys: Record<string, string> = {
  ...Object.fromEntries(STANDARD_KEYS.map((key) => [key, 'UNKNOWN'])),
  work_authorization: 'US citizen',
}

const out = {
  facts: [
    {
      id: 'f1',
      claim: 'Tom Candidate cut p99 checkout latency to 210ms',
      sourceSnippet: 'Cut p99 checkout latency from 840ms to 210ms',
      tags: ['backend', 'performance'],
    },
  ],
  standardAnswers: eightKeys,
  gaps: ['no end date for the Fenwick role'],
  // Required by the schema, blank where the document says nothing — a resume with a header
  // states some of the four, and two pasted sentences state none.
  contact: { name: 'Tom Candidate', email: '', phone: '', location: 'Portland, OR' },
}

const input = { pastedText: 'resume' }

describe('runProfileIngest', () => {
  it('returns the extracted profile', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await expect(runProfileIngest(input, generate)).resolves.toEqual(out)
  })

  it('asks Opus at high effort, with the system text and the pasted notes', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await runProfileIngest(input, generate)

    const sent = generate.mock.calls[0][0]
    expect(sent.setting).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
    expect(sent.system).toContain('You extract')
    expect(sent.parts).toEqual([{ text: expect.stringContaining('resume') }])
  })

  it('asks for exactly the eight standard keys and returns them as the record the app stores', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer({ ...out, standardAnswers: eightKeys })))
    const res = await runProfileIngest(input, generate)
    expect(generate.mock.calls[0][0].schema).toBe(ProfileIngestWireSchema)
    expect(res.standardAnswers).toEqual(eightKeys)
    expect(() => ProfileIngestOutSchema.parse(res)).not.toThrow()
  })

  it('refuses an answer that leaves a standard key out, after the one retry', async () => {
    const seven = Object.fromEntries(Object.entries(eightKeys).filter(([key]) => key !== 'salary_expectation'))
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer({ ...out, standardAnswers: seven })))
    await expect(runProfileIngest(input, generate)).rejects.toThrow(/standardAnswers\.salary_expectation/)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('rejects a fact the model gave no source for, rather than storing it', async () => {
    const unsourced = { ...out, facts: [{ ...out.facts[0], sourceSnippet: undefined }] }
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(unsourced)))
    await expect(runProfileIngest(input, generate)).rejects.toBeInstanceOf(FlowOutputError)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('does not call the model at all when there is nothing to read', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await expect(runProfileIngest({}, generate)).rejects.toThrow(/pdfBase64 or pastedText/)
    expect(generate).not.toHaveBeenCalled()
  })
})
