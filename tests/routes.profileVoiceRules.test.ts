import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Profile, VoiceRule } from '@/lib/types'

// The one-rule delete the review pane's Remove calls, with the auth guard and the db faked.
// What is under test is the contract: exactly the rule named by its text and time comes out,
// a rule already gone is a harmless 200, and a bad body is refused before the vault is read.

const { requireUser, getProfile, setProfile, removeVoiceRules } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getProfile: vi.fn(),
  setProfile: vi.fn(),
  removeVoiceRules: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireUser }))
vi.mock('@/lib/db', () => ({ getProfile, setProfile, removeVoiceRules }))

import { DELETE } from '@/app/api/profile/voice-rules/route'

const rules: VoiceRule[] = [
  { rule: 'Lead with the number', evidence: 'moved 12k up', createdAt: '2026-08-01T00:00:00.000Z' },
  { rule: 'replaces adjectives with numbers', evidence: 'fast → 12,000 requests a day', createdAt: '2026-11-19T10:00:00.000Z' },
  { rule: 'cuts openers', evidence: 'I am excited to → I own', createdAt: '2026-11-19T10:00:00.000Z' },
]
const profile: Profile = { facts: [], standardAnswers: {}, voiceRules: rules, gaps: [] }
const del = (body: unknown) =>
  new Request('https://example.test/api/profile/voice-rules', { method: 'DELETE', body: JSON.stringify(body) })

beforeEach(() => {
  vi.resetAllMocks()
  requireUser.mockResolvedValue({ uid: 'user-1' })
  getProfile.mockResolvedValue(profile)
  setProfile.mockResolvedValue(undefined)
  removeVoiceRules.mockResolvedValue(undefined)
})

describe('DELETE /api/profile/voice-rules', () => {
  it('removes the one rule named by its text and time, keeps the rest, and answers the list', async () => {
    const res = await DELETE(del({ rule: 'replaces adjectives with numbers', createdAt: '2026-11-19T10:00:00.000Z' }))
    expect(res.status).toBe(200)
    expect(removeVoiceRules).toHaveBeenCalledWith('user-1', [rules[1]])
    expect(setProfile).not.toHaveBeenCalled()
    await expect(res.json()).resolves.toEqual({ removed: true, voiceRules: [rules[0], rules[2]] })
  })

  it('removes every stored rule that matches both, passing each stored object', async () => {
    const twin = { ...rules[2] }
    getProfile.mockResolvedValue({ ...profile, voiceRules: [...rules, twin] })
    const res = await DELETE(del({ rule: 'cuts openers', createdAt: '2026-11-19T10:00:00.000Z' }))
    expect(removeVoiceRules).toHaveBeenCalledWith('user-1', [rules[2], twin])
    expect(removeVoiceRules.mock.calls[0][1][0]).toBe(rules[2])
    expect(removeVoiceRules.mock.calls[0][1][1]).toBe(twin)
    expect(setProfile).not.toHaveBeenCalled()
    await expect(res.json()).resolves.toEqual({ removed: true, voiceRules: [rules[0], rules[1]] })
  })

  it('does not remove a rule with the same text learned at another time', async () => {
    const res = await DELETE(del({ rule: 'Lead with the number', createdAt: '2026-11-19T10:00:00.000Z' }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ removed: false, voiceRules: rules })
    expect(removeVoiceRules).not.toHaveBeenCalled()
    expect(setProfile).not.toHaveBeenCalled()
  })

  it('answers 200 with removed false for a rule already gone, so a second click is harmless', async () => {
    const res = await DELETE(del({ rule: 'gone', createdAt: '2026-11-19T10:00:00.000Z' }))
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toMatchObject({ removed: false })
    expect(removeVoiceRules).not.toHaveBeenCalled()
    expect(setProfile).not.toHaveBeenCalled()
  })

  it('400s a body without a string rule and createdAt, before reading the profile', async () => {
    for (const body of [{}, { rule: 'x' }, { createdAt: 'x' }, { rule: 1, createdAt: 'x' }, null, []]) {
      const res = await DELETE(del(body))
      expect(res.status, JSON.stringify(body)).toBe(400)
      await expect(res.json()).resolves.toEqual({ error: 'send the rule and when it was learned' })
    }
    expect(getProfile).not.toHaveBeenCalled()
  })

  it('returns the auth guard’s answer and reads nothing without a user', async () => {
    requireUser.mockResolvedValue(new Response('{}', { status: 401 }))
    const res = await DELETE(del({ rule: 'cuts openers', createdAt: '2026-11-19T10:00:00.000Z' }))
    expect(res.status).toBe(401)
    expect(getProfile).not.toHaveBeenCalled()
  })
})
