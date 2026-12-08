import { describe, it, expect, vi, beforeEach } from 'vitest'
import { DATE_ASK } from '@/lib/rounds'
import type { InterviewRound } from '@/lib/types'

const { requireUser, getInterview, setInterviewDatetime } = vi.hoisted(() => ({
  requireUser: vi.fn(), getInterview: vi.fn(), setInterviewDatetime: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireUser }))
vi.mock('@/lib/db', () => ({ getInterview, setInterviewDatetime }))

import { PATCH } from '@/app/api/applications/[id]/interviews/[rid]/route'

const OTHER_ASK = { question: 'Is there a take-home after this?', why: 'The notice does not say.' }
const round = (over: Partial<InterviewRound> = {}): InterviewRound => ({
  id: 'r1', noticeRaw: 'A call.', roundType: 'technical', people: [], chat: [], createdAt: '2026-11-19T00:00:00.000Z',
  askHuman: [OTHER_ASK, DATE_ASK], ...over,
})
const patch = (body: unknown) =>
  new Request('https://example.test/api/applications/app-1/interviews/r1', { method: 'PATCH', body: JSON.stringify(body) })
const ctx = { params: Promise.resolve({ id: 'app-1', rid: 'r1' }) }

beforeEach(() => {
  vi.resetAllMocks()
  requireUser.mockResolvedValue({ uid: 'user-1' })
  getInterview.mockResolvedValue(round())
})

describe('PATCH /api/applications/[id]/interviews/[rid]', () => {
  it('sets the time, drops the date ask, keeps the others, and answers the round as stored', async () => {
    const stored = round({ datetime: '2026-12-03T22:00:00.000Z', askHuman: [OTHER_ASK] })
    getInterview.mockResolvedValueOnce(round()).mockResolvedValueOnce(stored)
    const res = await PATCH(patch({ datetime: '2026-12-03T22:00:00.000Z' }), ctx)
    expect(res.status).toBe(200)
    expect(setInterviewDatetime).toHaveBeenCalledWith('user-1', 'app-1', 'r1', '2026-12-03T22:00:00.000Z', [OTHER_ASK])
    await expect(res.json()).resolves.toEqual(stored)
  })

  it('takes a time with an offset as well as one in UTC', async () => {
    expect((await PATCH(patch({ datetime: '2026-12-03T14:00:00-08:00' }), ctx)).status).toBe(200)
  })

  it('clears the time with null and leaves the asks as they are', async () => {
    await PATCH(patch({ datetime: null }), ctx)
    expect(setInterviewDatetime).toHaveBeenCalledWith('user-1', 'app-1', 'r1', null, [OTHER_ASK, DATE_ASK])
  })

  it('400s anything but a zoned ISO time or null, and writes nothing', async () => {
    for (const body of [{ datetime: '2026-12-03T14:00' }, { datetime: 'Thursday 2pm' }, { datetime: '2026-12-32T10:00:00Z' }, { datetime: 7 }, {}, null, []]) {
      expect((await PATCH(patch(body), ctx)).status, JSON.stringify(body)).toBe(400)
    }
    expect(setInterviewDatetime).not.toHaveBeenCalled()
  })

  it('404s a round that is not there, before writing', async () => {
    getInterview.mockResolvedValue(null)
    expect((await PATCH(patch({ datetime: null }), ctx)).status).toBe(404)
    expect(setInterviewDatetime).not.toHaveBeenCalled()
  })

  it('returns the auth guard’s answer and reads nothing without a user', async () => {
    requireUser.mockResolvedValue(new Response('{}', { status: 401 }))
    expect((await PATCH(patch({ datetime: null }), ctx)).status).toBe(401)
    expect(getInterview).not.toHaveBeenCalled()
  })
})
