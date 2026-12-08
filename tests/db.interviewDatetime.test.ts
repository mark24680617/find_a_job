import { describe, it, expect, vi, beforeEach } from 'vitest'
import { FieldValue } from 'firebase-admin/firestore'
import { DATE_ASK } from '@/lib/rounds'
import type { AskHuman } from '@/lib/types'

// `setInterviewDatetime` against a fake Admin SDK: what the one write carries, and the path it
// walks to get there. Clearing a time has to remove the field — the app is configured with
// `ignoreUndefinedProperties` (src/lib/firebase/admin.ts), so `datetime: undefined` would be
// dropped and the old time would stay in the calendar export.

const { update, collectionOf, docOf } = vi.hoisted(() => ({
  update: vi.fn(),
  collectionOf: vi.fn(),
  docOf: vi.fn(),
}))

vi.mock('@/lib/firebase/admin', () => {
  // One chainable ref standing in for every collection and document on the way down, recording
  // the names it is asked for: a write aimed at the wrong round would be one update too.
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

import { setInterviewDatetime } from '@/lib/db'

beforeEach(() => {
  vi.resetAllMocks()
  update.mockResolvedValue(undefined)
})

describe('setInterviewDatetime', () => {
  it('writes the time and the asks in one update, on the round’s own document', async () => {
    await setInterviewDatetime('user-1', 'app-1', 'r1', '2026-12-03T22:00:00.000Z', [])

    expect(update).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith({ datetime: '2026-12-03T22:00:00.000Z', askHuman: [] })
    expect(collectionOf.mock.calls.map((c) => c[0])).toEqual(['users', 'applications', 'interviews'])
    expect(docOf.mock.calls.map((c) => c[0])).toEqual(['user-1', 'app-1', 'r1'])
  })

  it('removes the field for null rather than writing undefined', async () => {
    await setInterviewDatetime('user-1', 'app-1', 'r1', null, [DATE_ASK])

    const patch = update.mock.calls[0][0] as { datetime: FieldValue; askHuman: AskHuman[] }
    expect(Object.keys(patch).sort()).toEqual(['askHuman', 'datetime'])
    expect(patch.askHuman).toEqual([DATE_ASK])
    // The sentinel itself, not an `undefined` the SDK is configured to ignore.
    expect(patch.datetime).toBeInstanceOf(FieldValue)
    expect(patch.datetime.isEqual(FieldValue.delete())).toBe(true)
  })
})
