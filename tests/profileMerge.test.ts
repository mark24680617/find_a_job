import { describe, it, expect } from 'vitest'
import {
  blankContact,
  differsBesideContact,
  keepStoryFacts,
  mergeIngest,
  mergeStory,
  readContact,
} from '@/lib/profileMerge'
import type { Fact, Profile, ProfileContact } from '@/lib/types'

// The merge is where a second upload either extends the vault or quietly destroys it, so
// every rule gets a case: ids never collide, hand-entered answers survive, voice rules are
// untouched, gaps are replaced.

const fact = (id: string, claim: string): Fact => ({
  id,
  claim,
  sourceSnippet: claim,
  tags: ['backend'],
})

const stored: Profile = {
  facts: [fact('f1', 'Shipped the payments service'), fact('f2', 'Graduated in 2020')],
  standardAnswers: { work_authorization: 'US citizen', notice_period: 'UNKNOWN' },
  voiceRules: [
    { rule: 'Lead with the number', evidence: 'moved 12k up', createdAt: '2026-08-01T00:00:00Z' },
  ],
  gaps: ['no dates on the 2024 role'],
}

const ingested = {
  facts: [fact('f1', 'Cut p99 latency to 210ms'), fact('f2', 'Mentors two engineers')],
  standardAnswers: { relocation: 'UNKNOWN' },
  gaps: ['no links to the project'],
  contact: blankContact(),
}

const contact = (over: Partial<ProfileContact> = {}): ProfileContact => ({
  ...blankContact(),
  ...over,
})

describe('mergeIngest facts', () => {
  it('appends new facts after the existing ones', () => {
    const merged = mergeIngest(stored, ingested)
    expect(merged.facts.map((f) => f.claim)).toEqual([
      'Shipped the payments service',
      'Graduated in 2020',
      'Cut p99 latency to 210ms',
      'Mentors two engineers',
    ])
  })

  it('re-numbers incoming facts so ids never collide', () => {
    // The model numbers from f1 on every run; without the re-id a second upload would
    // hand two different facts the same id, and citations point at ids.
    const merged = mergeIngest(stored, ingested)
    expect(merged.facts.map((f) => f.id)).toEqual(['f1', 'f2', 'f3', 'f4'])
  })

  it('continues past the highest id in use, not past the count', () => {
    const sparse: Profile = { ...stored, facts: [fact('f1', 'one'), fact('f7', 'seven')] }
    expect(mergeIngest(sparse, ingested).facts.map((f) => f.id)).toEqual(['f1', 'f7', 'f8', 'f9'])
  })

  it('numbers from f1 into an empty profile', () => {
    const empty: Profile = { facts: [], standardAnswers: {}, voiceRules: [], gaps: [] }
    expect(mergeIngest(empty, ingested).facts.map((f) => f.id)).toEqual(['f1', 'f2'])
  })

  it('ignores stored ids that are not f<n> when picking the next one', () => {
    const odd: Profile = { ...stored, facts: [fact('imported-3', 'from elsewhere')] }
    expect(mergeIngest(odd, ingested).facts.map((f) => f.id)).toEqual(['imported-3', 'f1', 'f2'])
  })

  it('keeps everything else about an incoming fact', () => {
    const merged = mergeIngest(stored, ingested)
    expect(merged.facts[2]).toEqual({
      id: 'f3',
      claim: 'Cut p99 latency to 210ms',
      sourceSnippet: 'Cut p99 latency to 210ms',
      tags: ['backend'],
    })
  })

  it('does not mutate the profile it was given', () => {
    mergeIngest(stored, ingested)
    expect(stored.facts).toHaveLength(2)
    expect(stored.gaps).toEqual(['no dates on the 2024 role'])
  })
})

describe('mergeIngest standardAnswers', () => {
  const merge = (incoming: Record<string, string>) =>
    mergeIngest(stored, { ...ingested, standardAnswers: incoming }).standardAnswers

  it('never lets UNKNOWN overwrite an answer the candidate gave', () => {
    // Only the human knows these. A resume that simply fails to mention work
    // authorization must not erase the answer they typed in.
    expect(merge({ work_authorization: 'UNKNOWN' }).work_authorization).toBe('US citizen')
  })

  it('overwrites with a real value the input actually states', () => {
    expect(merge({ work_authorization: 'H-1B, transfer needed' }).work_authorization).toBe(
      'H-1B, transfer needed',
    )
  })

  it('overwrites a stored UNKNOWN with a real value', () => {
    expect(merge({ notice_period: 'two weeks' }).notice_period).toBe('two weeks')
  })

  it('records an unseen key as UNKNOWN so the candidate is asked', () => {
    expect(merge({ relocation: 'UNKNOWN' }).relocation).toBe('UNKNOWN')
  })

  it('keeps answers the ingest said nothing about', () => {
    expect(merge({}).work_authorization).toBe('US citizen')
  })

  it('drops a value that is not a string', () => {
    const merged = merge({ relocation: true as unknown as string })
    expect(merged.relocation).toBeUndefined()
  })
})

describe('mergeIngest voiceRules and gaps', () => {
  it('never wipes voice rules — they are learned from edits, not from resumes', () => {
    expect(mergeIngest(stored, ingested).voiceRules).toEqual(stored.voiceRules)
  })

  it('replaces gaps wholesale — they describe the profile as it now stands', () => {
    expect(mergeIngest(stored, ingested).gaps).toEqual(['no links to the project'])
  })

  it('clears gaps when the ingest found none left', () => {
    expect(mergeIngest(stored, { ...ingested, gaps: [] }).gaps).toEqual([])
  })
})

// mergeStory is mergeIngest for a different kind of input: a few sentences the candidate
// typed about one answer, not a document describing their whole career. Facts are appended and
// re-numbered the same way; standard answers only fill blanks (below); and gaps are kept, the
// difference it was first written for.

describe('mergeStory', () => {
  it('appends and re-numbers the story’s facts exactly as an ingest does', () => {
    const merged = mergeStory(stored, ingested)
    expect(merged.facts.map((f) => f.id)).toEqual(['f1', 'f2', 'f3', 'f4'])
    expect(merged.facts.map((f) => f.claim)).toEqual([
      'Shipped the payments service',
      'Graduated in 2020',
      'Cut p99 latency to 210ms',
      'Mentors two engineers',
    ])
  })

  it('never lets UNKNOWN overwrite an answer, and fills a stored UNKNOWN', () => {
    const merged = mergeStory(stored, {
      ...ingested,
      standardAnswers: { work_authorization: 'UNKNOWN', notice_period: 'two weeks' },
    })
    expect(merged.standardAnswers.work_authorization).toBe('US citizen')
    expect(merged.standardAnswers.notice_period).toBe('two weeks')
  })

  it('leaves the voice rules alone', () => {
    expect(mergeStory(stored, ingested).voiceRules).toEqual(stored.voiceRules)
  })

  it('KEEPS the existing gaps, where mergeIngest replaces them', () => {
    // A gaps list read off a whole resume says what the PROFILE is missing. Two paragraphs
    // about one job would be read as a profile missing almost everything, and letting that
    // replace the list would wipe the real one — the delta that makes this function exist.
    expect(mergeIngest(stored, ingested).gaps).toEqual(['no links to the project'])
    expect(mergeStory(stored, ingested).gaps).toEqual(['no dates on the 2024 role'])
  })

  it('keeps an empty gaps list empty rather than filling it from the story', () => {
    const noGaps: Profile = { ...stored, gaps: [] }
    expect(mergeStory(noGaps, ingested).gaps).toEqual([])
  })
})

// The contact block is the letterhead's first source, so what it does on a second reading is
// what decides whether a phone number the candidate typed survives their next resume.

describe('readContact', () => {
  it('reads the four fields and nothing else', () => {
    expect(
      readContact({
        name: 'Tom Candidate',
        email: 'tom@example.test',
        phone: '(503) 555-0161',
        location: 'Portland, OR',
        website: 'tom.example.test',
      }),
    ).toStrictEqual({
      name: 'Tom Candidate',
      email: 'tom@example.test',
      phone: '(503) 555-0161',
      location: 'Portland, OR',
    })
  })

  it('reads anything that is not four strings as blank', () => {
    for (const value of [undefined, null, 'a string', 42, { phone: 5551234 }]) {
      expect(readContact(value).phone).toBe('')
    }
  })

  it('folds newlines to a space and strips control characters', () => {
    // A letterhead field is one line of an address block: a newline left in one reaches the PDF
    // as a line the layout never planned for.
    expect(readContact({ location: 'Portland,\r\nOR' }).location).toBe('Portland, OR')
    expect(readContact({ name: 'Tom\u0007 Candidate' }).name).toBe('Tom Candidate')
  })

  it('cuts a field at the letterhead’s own 200', () => {
    expect(readContact({ name: 'a'.repeat(400) }).name).toHaveLength(200)
  })
})

describe('mergeIngest contact', () => {
  // Read back through `readContact`, which is how every reader gets at it: the stored field is
  // optional, so what the merge wrote is not a `ProfileContact` until something reads it as one.
  const merge = (existing: Profile, incoming: Partial<ProfileContact>) =>
    readContact(mergeIngest(existing, { ...ingested, contact: contact(incoming) }).contact)

  const stored_ = (over: Partial<ProfileContact>): Profile => ({ ...stored, contact: contact(over) })

  it('keeps a typed phone over the one the ingest read', () => {
    // Same principle as standardAnswers: the human wins, and a document that disagrees with
    // what they typed does not get to overwrite it.
    expect(merge(stored_({ phone: '(503) 555-0161' }), { phone: '(206) 555-0114' }).phone).toBe(
      '(503) 555-0161',
    )
  })

  it('fills a blank location from the ingest', () => {
    expect(merge(stored_({ phone: '(503) 555-0161' }), { location: 'Portland, OR' })).toStrictEqual({
      name: '',
      email: '',
      phone: '(503) 555-0161',
      location: 'Portland, OR',
    })
  })

  it('changes nothing when the ingest states none of the four', () => {
    const before = contact({ name: 'Tom Candidate', location: 'Portland, OR' })
    expect(merge({ ...stored, contact: before }, {})).toStrictEqual(before)
  })

  it('takes the ingest’s contact into a profile that has none', () => {
    expect(merge(stored, { name: 'Tom Candidate', email: 'tom@example.test' })).toStrictEqual({
      name: 'Tom Candidate',
      email: 'tom@example.test',
      phone: '',
      location: '',
    })
  })

  it('reads a stored contact of the wrong shape rather than trusting it', () => {
    const odd = { ...stored, contact: { phone: 5551234 } as unknown as ProfileContact }
    expect(merge(odd, { phone: '(503) 555-0161' }).phone).toBe('(503) 555-0161')
  })

  it('merges the story’s contact the same way', () => {
    const merged = mergeStory(stored_({ name: 'Tom Candidate' }), {
      ...ingested,
      contact: contact({ name: 'T. Candidate', phone: '(503) 555-0161' }),
    })
    expect(readContact(merged.contact)).toStrictEqual(
      contact({ name: 'Tom Candidate', phone: '(503) 555-0161' }),
    )
  })
})

/**
 * The comparison the profile screen's rule 1 is made of. A changeset names facts by id, so what
 * it can land on wrongly is a fact edited locally — never a contact field, which is why the block
 * a reading has just filled in must not be what refuses the reading's own facts.
 */
describe('differsBesideContact', () => {
  it('reads a contact-only difference as no difference at all', () => {
    const filled = { ...stored, contact: contact({ name: 'Tom Candidate' }) }
    expect(differsBesideContact(filled, stored)).toBe(false)
    expect(differsBesideContact(stored, filled)).toBe(false)
  })

  it('reads a blank contact on a profile that has none as no difference either', () => {
    expect(differsBesideContact({ ...stored, contact: blankContact() }, stored)).toBe(false)
  })

  it('still sees an edited fact', () => {
    const edited = {
      ...stored,
      contact: contact({ name: 'Tom Candidate' }),
      facts: [fact('f1', 'Shipped the payments service in 2024'), stored.facts[1]],
    }
    expect(differsBesideContact(edited, stored)).toBe(true)
  })

  it('still sees an answered gap and a typed standard answer', () => {
    expect(differsBesideContact({ ...stored, gaps: [] }, stored)).toBe(true)
    expect(
      differsBesideContact(
        { ...stored, standardAnswers: { ...stored.standardAnswers, notice_period: 'Two weeks' } },
        stored,
      ),
    ).toBe(true)
  })
})

describe('mergeStory standard answers — a story fills blanks only', () => {
  it('never replaces an answer the person has, and fills an UNKNOWN, blank or missing one', () => {
    const merged = mergeStory(
      { ...stored, standardAnswers: { work_authorization: 'US citizen', notice_period: 'UNKNOWN', salary_expectation: '' } },
      { ...ingested, standardAnswers: { work_authorization: 'Needs sponsorship', notice_period: 'two weeks', salary_expectation: '$150k', relocation: 'UNKNOWN' } },
    )
    expect(merged.standardAnswers).toEqual({
      work_authorization: 'US citizen',
      notice_period: 'two weeks',
      salary_expectation: '$150k',
      relocation: 'UNKNOWN',
    })
  })

  it('never writes UNKNOWN over a stored blank or UNKNOWN', () => {
    const merged = mergeStory(
      { ...stored, standardAnswers: { notice_period: 'UNKNOWN', salary_expectation: '' } },
      { ...ingested, standardAnswers: { notice_period: 'UNKNOWN', salary_expectation: 'UNKNOWN' } },
    )
    expect(merged.standardAnswers).toEqual({ notice_period: 'UNKNOWN', salary_expectation: '' })
  })

  it('leaves mergeIngest as it was: the resume path still takes a stated value', () => {
    const merged = mergeIngest(stored, { ...ingested, standardAnswers: { work_authorization: 'Needs sponsorship' } })
    expect(merged.standardAnswers.work_authorization).toBe('Needs sponsorship')
  })
})

describe('keepStoryFacts', () => {
  const STORY = 'The billing job double-charged 40 accounts.\nI wrote the  idempotency key that Sunday.'
  const withSnippets = (...snippets: string[]) => ({
    ...ingested,
    facts: snippets.map((sourceSnippet, i) => ({ id: `f${i + 1}`, claim: `claim ${i + 1}`, sourceSnippet, tags: ['billing'] })),
  })

  it('keeps a fact whose snippet the story contains, whitespace normalised on both sides', () => {
    const { kept, dropped } = keepStoryFacts(withSnippets('I wrote the idempotency key\nthat Sunday.'), STORY)
    expect(kept.facts.map((f) => f.claim)).toEqual(['claim 1'])
    expect(dropped).toBe(0)
  })

  it('drops a fact whose snippet is not in the story, and counts it', () => {
    const { kept, dropped } = keepStoryFacts(withSnippets('I wrote the idempotency key that Sunday.', 'I led a team of twelve.'), STORY)
    expect(kept.facts.map((f) => f.claim)).toEqual(['claim 1'])
    expect(dropped).toBe(1)
  })

  it('drops a fact with a blank snippet', () => {
    expect(keepStoryFacts(withSnippets('', '   '), STORY)).toMatchObject({ kept: { facts: [] }, dropped: 2 })
  })

  it('matches case and punctuation as written: a straight apostrophe is not the story’s typographic one', () => {
    const story = 'I’d never shipped a ledger before.'
    expect(keepStoryFacts(withSnippets("I'd never shipped a ledger before."), story).dropped).toBe(1)
    expect(keepStoryFacts(withSnippets('i’d never shipped a ledger before.'), story).dropped).toBe(1)
  })

  it('passes the standard answers and the gaps through untouched, and a blank contact stays blank', () => {
    const given = withSnippets('nowhere in the story')
    expect({ ...keepStoryFacts(given, STORY).kept, facts: [] }).toEqual({ ...given, facts: [] })
  })

  const CONTACT_STORY = 'I moved to Lisbon,\n  Portugal in 2024 and still answer on +351 912 345 678.'
  const withContact = (contact: ProfileContact) => ({ ...withSnippets(), contact })

  it('keeps a contact value the story states, whitespace normalised, and blanks one it does not', () => {
    const { kept, dropped } = keepStoryFacts(
      withContact({ name: 'Tom Candidate', email: 'tom@example.test', phone: '+351 912 345 678', location: 'Lisbon, Portugal' }),
      CONTACT_STORY,
    )
    expect(kept.contact).toEqual({ name: '', email: '', phone: '+351 912 345 678', location: 'Lisbon, Portugal' })
    expect(dropped).toBe(0)
  })

  it('matches a contact value as written: one the model reformatted is blanked', () => {
    const { kept } = keepStoryFacts(
      withContact({ name: '', email: '', phone: '(503) 555-0161', location: 'Portland, OR' }),
      'Call me on 503 555 0161; I live in Portland, Oregon.',
    )
    expect(kept.contact).toEqual({ name: '', email: '', phone: '', location: '' })
  })

  it('blanks a contact value that is only whitespace', () => {
    expect(keepStoryFacts(withContact({ name: '   ', email: '', phone: '', location: '' }), CONTACT_STORY).kept.contact.name).toBe('')
  })

  it('counts facts only in dropped, however many contact values it blanks', () => {
    const given = {
      ...withSnippets('I wrote the idempotency key that Sunday.'),
      contact: { name: 'Tom Candidate', email: 'tom@example.test', phone: '555 0100', location: 'Lisbon' },
    }
    expect(keepStoryFacts(given, STORY).dropped).toBe(0)
  })
})
