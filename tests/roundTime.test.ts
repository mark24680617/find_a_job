import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { InterviewRound } from '@/lib/types'

vi.mock('@/lib/firebase/client', () => ({ auth: {} }))
vi.mock('@/lib/apiFetch', () => ({ apiFetch: vi.fn(), apiDownload: vi.fn(), ApiError: class ApiError extends Error {} }))

import { apiFetch } from '@/lib/apiFetch'
import { RoundTime, RoundTimeField, patchRoundTime, type RoundTimeFieldProps } from '@/components/interviews/RoundTime'

const base: InterviewRound = { id: 'r1', noticeRaw: '', roundType: 'technical', people: [], chat: [], createdAt: '2026-11-19T00:00:00.000Z' }
const render = (over: Partial<InterviewRound> = {}) =>
  renderToStaticMarkup(createElement(RoundTime, { appId: 'app-1', round: { ...base, ...over }, onRound: () => {} }))

describe('RoundTime', () => {
  it('offers to set the time when the notice stated none', () => {
    const markup = render({ roundType: 'technical' })
    expect(markup).toContain('Time not stated')
    expect(markup).toContain('Set the time')
  })

  it('offers to set the deadline on a take-home', () => {
    const markup = render({ roundType: 'take-home' })
    expect(markup).toContain('Deadline not stated')
    expect(markup).toContain('Set the deadline')
  })

  it('shows the stored time and offers to change it', () => {
    const markup = render({ datetime: '2026-12-03T22:00:00.000Z' })
    expect(markup).toContain('dateTime="2026-12-03T22:00:00.000Z"')
    expect(markup).toContain('Change')
    expect(markup).not.toContain('Set the time')
  })

  it('names what Change changes, for a screen reader, starting with the word on the button', () => {
    expect(render({ datetime: '2026-12-03T22:00:00.000Z' })).toContain('aria-label="Change the time"')
    expect(render({ roundType: 'take-home', datetime: '2026-12-03T22:00:00.000Z' })).toContain('aria-label="Change the deadline"')
  })

  it('shows a take-home’s time as its due date', () => {
    expect(render({ roundType: 'take-home', datetime: '2026-12-03T22:00:00.000Z' })).toContain('Due ')
  })

  it('names the people after the time, as the page did', () => {
    expect(render({ people: ['Sam Okafor — Engineering'] })).toContain('with Sam Okafor — Engineering')
  })

  it('shows no field until asked', () => {
    expect(render()).not.toContain('datetime-local')
  })
})

const field = (over: Partial<RoundTimeFieldProps> = {}) =>
  renderToStaticMarkup(
    createElement(RoundTimeField, {
      takeHome: false, hasTime: true, value: '2026-12-03T14:00', busy: false, error: '',
      onChange: () => {}, onSave: () => {}, onCancel: () => {}, onClear: () => {},
      ...over,
    }),
  )
const disabledCount = (markup: string) => markup.split('disabled=""').length - 1

describe('RoundTimeField — the open field', () => {
  it('offers Clear, named for a screen reader, when the round has a time', () => {
    const markup = field()
    expect(markup).toContain('>Clear</button>')
    expect(markup).toContain('aria-label="Clear the time"')
  })

  it('names the deadline on a take-home', () => {
    expect(field({ takeHome: true })).toContain('aria-label="Clear the deadline"')
  })

  it('offers no Clear when the round has no time to clear', () => {
    expect(field({ hasTime: false })).not.toContain('Clear')
  })

  it('keeps the field, Save and Cancel as they were', () => {
    const markup = field()
    expect(markup).toContain('type="datetime-local"')
    expect(markup).toContain('>Save</button>')
    expect(markup).toContain('>Cancel</button>')
  })

  it('disables Save, Cancel and Clear while a request runs', () => {
    expect(disabledCount(field({ busy: true }))).toBe(3)
  })

  it('lets Cancel and Clear work on an empty field, where only Save waits for a time', () => {
    const markup = field({ value: '' })
    expect(disabledCount(markup)).toBe(1)
    expect(markup).toMatch(/<button type="submit"[^>]*disabled=""/)
  })

  it('shows a failure in the alert paragraph, and no alert when there is none', () => {
    const markup = field({ error: 'That time wasn’t cleared. Try again.' })
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('That time wasn’t cleared. Try again.')
    expect(field()).not.toContain('role="alert"')
  })
})

describe('patchRoundTime', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset()
  })

  it('clears with a null datetime, sent as JSON to the round’s own route', async () => {
    vi.mocked(apiFetch).mockResolvedValue(base)
    await expect(patchRoundTime('app-1', 'r1', null)).resolves.toEqual(base)
    expect(apiFetch).toHaveBeenCalledWith('/api/applications/app-1/interviews/r1', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{"datetime":null}',
    })
  })

  it('sets the time it is given', async () => {
    vi.mocked(apiFetch).mockResolvedValue(base)
    await patchRoundTime('app-1', 'r1', '2026-12-03T22:00:00.000Z')
    expect(vi.mocked(apiFetch).mock.calls[0][1]).toMatchObject({ body: '{"datetime":"2026-12-03T22:00:00.000Z"}' })
  })

  it('lets a refusal through for the caller to show', async () => {
    vi.mocked(apiFetch).mockRejectedValue(new Error('not found'))
    await expect(patchRoundTime('app-1', 'r1', null)).rejects.toThrow('not found')
  })
})
