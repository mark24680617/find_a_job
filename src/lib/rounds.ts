import type { AskHuman, RoundType } from '@/lib/types'

/**
 * What each round is called in front of a person. The stored values are slugs the model
 * writes; these are the words that go on a card and into a calendar entry, and they live
 * here rather than in a component because the .ics route needs the same ones.
 */
export const ROUND_LABEL: Record<RoundType, string> = {
  'recruiter-screen': 'Recruiter screen',
  technical: 'Technical',
  'system-design': 'System design',
  behavioral: 'Behavioral',
  panel: 'Panel',
  onsite: 'Onsite',
  'take-home': 'Take-home',
  other: 'Interview',
}

/** `Sat 5 Sep, 10:00` in the reader's own zone — the only zone an interview matters in. */
export function formatWhen(iso: string | undefined): string {
  const at = Date.parse(iso ?? '')
  if (Number.isNaN(at)) return ''
  return new Date(at).toLocaleString(undefined, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/** An ISO 8601 date-time with a zone designator. A zoneless one would be read in the server's UTC. */
export const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/

/** The question a round carries when the notice's time was not kept. */
export const DATE_ASK: AskHuman = {
  question: 'When is this round, or when is it due?',
  why: 'The notice’s date could not be confirmed from its own words, so it was left blank rather than guessed. Set it on the round’s page when you know it.',
}

/**
 * What after a number makes it a clock time or a duration, not the day: am / pm (a.m. / p.m.) in
 * any case; a colon then a digit; min, mins, minute, minutes, hour or hours in any case, or hr or
 * hrs in lowercase only (capital "HR" is a word), after optional whitespace or one hyphen or dash
 * (U+2010 to U+2015 included). A letter after am, pm or a unit makes it a word, not a time. A
 * number straight after a colon is excluded by the lookbehind where this is used. Each alternative
 * may scan only the whitespace run right after the number, so a pasted notice reads in one pass:
 * keep it so (tests/linearTime.test.ts times it).
 */
const NOT_A_DAY = String.raw`\s*[aApP]\.?[mM]\.?(?![a-zA-Z])|:\d|(?:\s*|[-\u2010-\u2015])(?:[mM][iI][nN][sS]?|[mM][iI][nN][uU][tT][eE][sS]?|hrs?|[hH][oO][uU][rR][sS]?)(?![a-zA-Z])`

/**
 * The model's datetime, kept only when it parses with a zone, lies between the day before today
 * and 365 days after it, and its day of the month — as written, the notice's own local date —
 * stands alone as a number in the notice. A number that is a clock time or a duration ("2pm",
 * "14:30", "30-minute") is not the notice naming its day. Anything else is null: no time rather
 * than a guess.
 */
export function checkedDatetime(datetime: string | null, noticeText: string, today: string): string | null {
  if (datetime === null || !ISO_WITH_ZONE.test(datetime)) return null
  const t = Date.parse(datetime)
  if (Number.isNaN(t)) return null
  const DAY = 86_400_000
  const start = Date.parse(`${today}T00:00:00Z`)
  if (t < start - DAY || t >= start + 366 * DAY) return null
  const day = Number(datetime.slice(8, 10))
  return new RegExp(`(?<![\\d:])0?${day}(?!\\d)(?!${NOT_A_DAY})`).test(noticeText) ? datetime : null
}

/**
 * A stored time as a `datetime-local` field holds it: `YYYY-MM-DDTHH:mm` in this runtime's zone,
 * which in the browser is the reader's own. Empty for no time or an unreadable one.
 */
export function toLocalInput(iso: string | undefined): string {
  const at = Date.parse(iso ?? '')
  if (Number.isNaN(at)) return ''
  const d = new Date(at)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * What a `datetime-local` field holds, read in this runtime's zone and sent as UTC ISO — a time
 * with a zone, which is what the round's PATCH takes. Null for a blank or unreadable field.
 */
export function fromLocalInput(value: string): string | null {
  const at = Date.parse(value)
  if (value === '' || Number.isNaN(at)) return null
  return new Date(at).toISOString()
}
