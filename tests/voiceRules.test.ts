import { describe, it, expect } from 'vitest'
import { EVIDENCE_CAP, evidenceFragments, evidenceHolds } from '@/lib/voiceRules'

const DRAFT = 'I am excited to say I own a fast payments service.'
const FINAL = 'I own a payments service handling 12,000 requests a day.'

describe('evidenceFragments', () => {
  it('reads the quoted spans when there are quotes, and nothing around them', () => {
    expect(evidenceFragments('You replaced “a fast” with “12,000”.')).toEqual(['a fast', '12,000'])
    expect(evidenceFragments('deleted "I am excited to"')).toEqual(['I am excited to'])
  })
  it('splits on arrows when nothing is quoted', () => {
    expect(evidenceFragments('a → b -> c => d')).toEqual(['a', 'b', 'c', 'd'])
  })
  it('reads the whole evidence when there is neither', () => {
    expect(evidenceFragments('  shortens   sentences ')).toEqual(['shortens sentences'])
  })
  it('drops empty pieces', () => {
    expect(evidenceFragments('""')).toEqual([])
    expect(evidenceFragments('→')).toEqual([])
  })
})

describe('evidenceHolds', () => {
  it.each([
    'fast → 12,000 requests a day',
    'I am excited to → I own',
    '"I am excited to say" -> "I own"',
    'You replaced “a fast payments service” with “12,000 requests a day”.',
    'deleted "I am excited to"',
    'fast  =>  12,000\nrequests a day',
  ])('keeps evidence made of fragments of the two texts: %j', (evidence) => {
    expect(evidenceHolds(evidence, DRAFT, FINAL)).toBe(true)
  })

  it.each([
    'shortens sentences', // a description, not a quote
    'fast → 15,000 requests a day', // one side is in neither text
    '“dramatically improved” → “12,000 requests a day”',
    'Fast → 12,000 requests a day', // case as written
    '""',
    '',
  ])('drops evidence that is not: %j', (evidence) => {
    expect(evidenceHolds(evidence, DRAFT, FINAL)).toBe(false)
  })

  it('keeps evidence of exactly the cap that holds, and drops one character more', () => {
    const atCap = 'fast' + ' '.repeat(EVIDENCE_CAP - 'fast'.length)
    expect(atCap).toHaveLength(1000)
    expect(evidenceHolds(atCap, DRAFT, FINAL)).toBe(true)
    expect(evidenceHolds(`${atCap} `, DRAFT, FINAL)).toBe(false)
  })
})
