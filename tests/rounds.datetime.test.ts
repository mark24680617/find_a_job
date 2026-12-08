import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest'
import { checkedDatetime, fromLocalInput, ISO_WITH_ZONE, toLocalInput } from '@/lib/rounds'

const TODAY = '2026-11-19'

describe('checkedDatetime', () => {
  it.each([
    ['2026-12-03T14:00:00-08:00', 'Thursday, December 3 at 2pm PT'],
    ['2026-12-03T23:00:00-08:00', 'Thursday 3 December, 11pm PT'], // the 4th in UTC: the day as written counts
    ['2026-11-18T00:00:00Z', 'Tuesday 18 November, midnight UTC'], // the day before today, inclusive
    ['2027-11-19T23:59:00Z', 'Due by 19 November 2027, 23:59 UTC'], // the last day in the window
    ['2026-12-03T14:00:00.000Z', 'Due 03/12 at 14:00 UTC'],
  ])('keeps %s for %j', (datetime, notice) => {
    expect(checkedDatetime(datetime, notice, TODAY)).toBe(datetime)
  })

  it.each([
    ['2025-12-03T14:00:00-08:00', 'Thursday, December 3 at 2pm PT'], // a year in the past
    ['2026-11-17T23:59:00Z', 'Monday 17 November'], // before yesterday
    ['2027-11-20T00:00:00Z', 'Saturday 20 November 2027'], // past today + 365 days
    ['2026-11-26T14:00:00-08:00', 'next Thursday at 2pm PT'], // a day the notice never names
    ['2026-12-03T14:00:00', 'Thursday, December 3 at 2pm'], // no zone
    ['2026-12-32T10:00:00Z', 'December 32'], // Date.parse refuses it
    ['Thursday 2pm', 'Thursday 2pm'], // not ISO
    ['2026-12-03T14:00:00Z', 'Room 1300, 2pm UTC'], // a 3 inside a longer number is not the day
  ])('nulls %s for %j', (datetime, notice) => {
    expect(checkedDatetime(datetime, notice, TODAY)).toBeNull()
  })

  it('keeps null as null', () => {
    expect(checkedDatetime(null, 'whenever suits', TODAY)).toBeNull()
  })
})

describe('checkedDatetime — clock and duration numbers do not name the day', () => {
  const HALF_HOUR = 'A 30-minute call with our recruiter next Thursday at 2pm PT'

  it.each([
    ['2026-12-02T14:00:00-08:00', 'Call on the 2nd at 2pm PT'],
    ['2026-12-03T15:00:00-08:00', 'December 3 at 3pm PT'],
    ['2026-11-30T14:30:00Z', 'at 14:30 on 30 November'],
    ['2026-11-30T09:00:00-08:00', 'A 45-minute call on 30 November at 9 AM PT'],
    ['2026-12-03T10:00:00+01:00', 'Onsite Dec 3 Amsterdam office, 10:00 CET'], // "am" with a letter after it is not a clock
  ])('keeps %s for %j', (datetime, notice) => {
    expect(checkedDatetime(datetime, notice, TODAY)).toBe(datetime)
  })

  it.each([
    ['2026-11-30T14:00:00-08:00', HALF_HOUR], // the 30 is a duration
    ['2026-12-02T14:00:00-08:00', HALF_HOUR], // the 2 is a clock time
    ['2026-11-30T14:30:00Z', 'at 14:30 UTC'], // after a colon
    ['2026-12-02T14:30:00-08:00', 'Next Wednesday, 2:30 PT'], // before a colon and a digit
    ['2026-12-02T14:00:00-08:00', 'A call at 2 p.m. PT next week'],
    ['2026-11-30T10:00:00Z', 'A 30 min chat on Friday'],
    ['2026-12-01T10:00:00Z', 'A 1-hour onsite next week'],
  ])('nulls %s for %j', (datetime, notice) => {
    expect(checkedDatetime(datetime, notice, TODAY)).toBeNull()
  })
})

describe('checkedDatetime — capital "HR" is a word, and a unit after any hyphen or dash is a duration', () => {
  it.each([
    ['2026-12-01T10:00:00-08:00', 'Dec 1 HR screen with Dana Whitlock'],
    ['2026-12-03T10:00:00-08:00', 'Date: December 3\nHR contact: Dana Whitlock'],
    ['2026-12-03T09:00:00-06:00', 'Onsite Dec 3 Minneapolis office'],
    ['2026-12-01T10:00:00Z', 'Please allow 1 HR'], // the accepted cost: capitals are not read as a duration
  ])('keeps %s for %j', (datetime, notice) => {
    expect(checkedDatetime(datetime, notice, TODAY)).toBe(datetime)
  })

  it.each([
    ['2026-12-01T10:00:00Z', 'a 1 hr call next week'],
    ['2026-12-02T14:00:00-08:00', 'Next week at 2 PM PT'], // am and pm in any case
    ['2026-11-30T10:00:00Z', '30 MIN intro call next week'], // min in any case
    ['2026-11-30T10:00:00Z', 'a 30\u2011minute call next week'], // U+2011, a non-breaking hyphen
    ['2026-11-30T10:00:00Z', 'a 30\u2013minute call next week'], // U+2013, an en dash
    ['2026-12-03T10:03:00Z', 'Call at 10:03 next week'],
  ])('nulls %s for %j', (datetime, notice) => {
    expect(checkedDatetime(datetime, notice, TODAY)).toBeNull()
  })
})

describe('the datetime-local field', () => {
  beforeAll(() => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
  })
  afterAll(() => {
    vi.unstubAllEnvs()
  })

  it('runs in a zone that is not UTC', () => {
    expect(new Date('2026-12-03T22:00:00.000Z').getTimezoneOffset()).not.toBe(0)
  })
  it('round-trips a stored UTC time, in whatever zone the test runs', () => {
    expect(fromLocalInput(toLocalInput('2026-12-03T22:00:00.000Z'))).toBe('2026-12-03T22:00:00.000Z')
  })
  it('reads a stored offset time as the same instant', () => {
    expect(fromLocalInput(toLocalInput('2026-12-03T14:00:00-08:00'))).toBe('2026-12-03T22:00:00.000Z')
  })
  it('fills the field in the shape the control takes', () => {
    expect(toLocalInput('2026-12-03T22:00:00.000Z')).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)
  })
  it('leaves the field empty for no time or an unreadable one', () => {
    expect(toLocalInput(undefined)).toBe('')
    expect(toLocalInput('soon')).toBe('')
  })
  it('reads a blank or unreadable field as null, and anything else as what the PATCH accepts', () => {
    expect(fromLocalInput('')).toBeNull()
    expect(fromLocalInput('not a time')).toBeNull()
    expect(ISO_WITH_ZONE.test(fromLocalInput('2026-12-03T14:00')!)).toBe(true)
  })
})
