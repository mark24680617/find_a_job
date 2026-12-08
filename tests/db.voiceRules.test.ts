import { describe, it, expect, vi, beforeEach } from 'vitest'
import { FieldValue } from 'firebase-admin/firestore'
import type { VoiceRule } from '@/lib/types'

// `removeVoiceRules` against a fake Admin SDK: one `update` on the profile document whose
// `voiceRules` is an `arrayRemove` sentinel, so a profile write landing meanwhile is not reverted
// by a whole-document rewrite.

const { update, collectionOf, docOf } = vi.hoisted(() => ({
  update: vi.fn(),
  collectionOf: vi.fn(),
  docOf: vi.fn(),
}))

vi.mock('@/lib/firebase/admin', () => {
  const ref = {
    collection: (name: string) => {
      collectionOf(name)
      return ref
    },
    doc: (id: string) => {
      docOf(id)
      return ref
    },
    update,
  }
  return { adminDb: ref, adminAuth: {} }
})

import { removeVoiceRules } from '@/lib/db'

const rule: VoiceRule = { rule: 'cuts openers', evidence: 'I am excited to → I own', createdAt: '2026-11-19T10:00:00.000Z' }

beforeEach(() => {
  vi.resetAllMocks()
  update.mockResolvedValue(undefined)
})

describe('removeVoiceRules', () => {
  it('removes the rules it is given with one arrayRemove update on the user’s document', async () => {
    await removeVoiceRules('user-1', [rule])

    expect(update).toHaveBeenCalledTimes(1)
    const patch = update.mock.calls[0][0] as { voiceRules: FieldValue }
    expect(Object.keys(patch)).toEqual(['voiceRules'])
    expect(patch.voiceRules.isEqual(FieldValue.arrayRemove(rule))).toBe(true)
    expect(collectionOf.mock.calls.map((c) => c[0])).toEqual(['users'])
    expect(docOf.mock.calls.map((c) => c[0])).toEqual(['user-1'])
  })
})
