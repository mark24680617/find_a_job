import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { VoiceRule } from '@/lib/types'

vi.mock('@/lib/firebase/client', () => ({ auth: {} }))
vi.mock('@/lib/apiFetch', () => ({ apiFetch: vi.fn(), apiDownload: vi.fn(), ApiError: class ApiError extends Error {} }))

import { LearnedRules, learnedFrom } from '@/components/review/LearnedRules'

const r1: VoiceRule = { rule: 'replaces adjectives with numbers', evidence: 'fast → 12,000 requests a day', createdAt: '2026-11-19T10:00:00.000Z' }
const r2: VoiceRule = { rule: 'cuts openers', evidence: 'I am excited to → I own', createdAt: '2026-11-19T10:00:00.000Z' }
const count = (html: string, s: string) => html.split(s).length - 1

describe('LearnedRules', () => {
  it('lists each learned rule with Keep and Remove', () => {
    const html = renderToStaticMarkup(createElement(LearnedRules, { rules: [r1, r2] }))
    expect(count(html, 'Learned:')).toBe(2)
    expect(html).toContain('replaces adjectives with numbers')
    expect(html).toContain('cuts openers')
    expect(count(html, '>Keep<')).toBe(2)
    expect(count(html, '>Remove<')).toBe(2)
    expect(html).toContain('aria-label="Keep voice rule: cuts openers"')
    expect(html).toContain('aria-label="Remove voice rule: cuts openers"')
  })
  it('renders nothing when nothing was learned', () => {
    expect(renderToStaticMarkup(createElement(LearnedRules, { rules: [] }))).toBe('')
  })
})

describe('learnedFrom', () => {
  it('reads the rules off a finalize answer', () => {
    expect(learnedFrom({ question: { q: 'x' }, newRules: [r1] })).toEqual([r1])
  })
  it('reads anything else as no rules', () => {
    for (const res of [undefined, null, {}, { newRules: 'x' }, { newRules: [{ rule: 1, evidence: 'e', createdAt: 'c' }] }]) {
      expect(learnedFrom(res), JSON.stringify(res)).toEqual([])
    }
  })
})
