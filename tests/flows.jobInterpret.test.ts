import { describe, it, expect, vi } from 'vitest'
import { runJobInterpret } from '@/ai/flows/jobInterpret'
import type { StructuredCall } from '@/ai/model'
import { JobInterpretOutSchema } from '@/ai/schemas'
import type { Fact } from '@/lib/types'
import { answer } from './fixtures/modelAnswer'

// The model call is injected, so this exercises the real prompt, the real schema and the
// real setting — everything except the network.

const facts: Fact[] = [
  { id: 'f1', claim: 'Three years backend on payments', sourceSnippet: 'Backend engineer', tags: ['backend'] },
  { id: 'f2', claim: 'Ships Go in production', sourceSnippet: 'Written in Go', tags: ['go'] },
]

const out = {
  company: 'TRM Labs',
  role: 'Staff Backend Engineer',
  roleFacts: ['Payments platform', 'Remote, US'],
  gates: [
    { requirement: '8 years of production Go', met: 'no' as const, posture: 'explicit' as const, note: 'Minimum 8 years' },
  ],
  themes: ['backend', 'payments', 'go'],
  scope: 'per-application' as const,
  advisory: 'The 8-year minimum is explicit and you have three; skip unless a referral can vouch for the gap.',
}

describe('runJobInterpret', () => {
  it('returns the parsed posting', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await expect(runJobInterpret({ jdText: 'a posting', today: '2026-09-14', facts }, generate)).resolves.toEqual(out)
  })

  it('asks Opus at high effort against the posting schema', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await runJobInterpret({ jdText: 'a posting', today: '2026-09-14', facts }, generate)

    const sent = generate.mock.calls[0][0]
    expect(sent.setting).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
    expect(sent.schema).toBe(JobInterpretOutSchema)
    expect(sent.system).toContain('You interpret one job posting')
  })

  it('sends the posting, today’s date and a snippet-free fact summary', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await runJobInterpret({ jdText: 'Staff Backend Engineer, 8 years Go', today: '2031-02-03', facts }, generate)

    const parts = generate.mock.calls[0][0].parts
    const text = parts.map((p) => ('text' in p ? p.text : '')).join('\n')
    expect(text).toContain('Staff Backend Engineer, 8 years Go')
    expect(text).toContain('f1: Three years backend on payments')
    expect(text).toContain('f2: Ships Go in production')
    expect(text).toContain("Today's date: 2031-02-03.")
    // Provenance snippets stay in the vault; the gate judgment never sees them.
    expect(text).not.toContain('Written in Go')
  })

  it('interprets a posting for a candidate with no facts yet', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.resolve(answer(out)))
    await expect(runJobInterpret({ jdText: 'a posting', today: '2026-09-14', facts: [] }, generate)).resolves.toEqual(out)
    expect(generate).toHaveBeenCalledTimes(1)
  })
})
