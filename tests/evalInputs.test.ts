import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import * as inputs from '../scripts/eval/inputs'

const MOVED = [
  'TOM_FACTS', 'ASHBY_JOB_ID', 'MARRAM', 'MARRAM_JD', 'MARRAM_QUESTION', 'TOM_STANDARD_ANSWERS', 'TOM_VOICE_RULES',
  'FEEDBACK_DRAFT', 'FEEDBACK_FINAL', 'FEEDBACK_EXISTING', 'FOUNDING_ENGINEER_JD', 'MARK_FACTS', 'FOUNDING_ENGINEER',
  'COVER_LETTER_QUESTION', 'MARK_STANDARD_ANSWERS', 'MARK_VOICE_RULES', 'LAUNCH_STORY', 'STORY_QUESTION',
  'INTERVIEW_NOTICE', 'TOM_BLURB', 'HELD_CLAIM', 'PLANTED_CLAIM', 'PROSE_ANSWERS', 'CODING_ANSWERS',
  'TOM_LETTERHEAD', 'TOM_LETTER', 'TOM_LETTER_STORY',
]

describe('scripts/eval/inputs', () => {
  it('exports every input the smoke used to declare', () => {
    for (const name of MOVED) expect(inputs, name).toHaveProperty(name)
  })

  it('leaves exactly one copy: the smoke declares none of them any more', () => {
    const smoke = readFileSync(new URL('../scripts/smoke-flows.ts', import.meta.url), 'utf8')
    for (const name of MOVED) expect(smoke, name).not.toMatch(new RegExp(`^const ${name}\\b`, 'm'))
  })

  it('adds a notice that states a day but no year, for the date check', () => {
    expect(inputs.INTERVIEW_NOTICE_YEARLESS).toContain('Thursday, December 3 at 2pm PT')
    expect(inputs.INTERVIEW_NOTICE_YEARLESS).not.toMatch(/\b(19|20)\d{2}\b/)
  })

  it('pins the evaluation clock', () => {
    expect(inputs.EVAL_TODAY).toBe('2026-11-19')
    expect(inputs.EVAL_NOW.toISOString()).toBe('2026-11-19T12:00:00.000Z')
  })

  it('reads the tests/fixtures inputs when asked', () => {
    expect(inputs.readText(inputs.TOM_RESUME_FIXTURE).length).toBeGreaterThan(0)
    expect(inputs.readText(inputs.FORM_TEXT_FIXTURE).length).toBeGreaterThan(0)
    expect(inputs.readBase64(inputs.FORM_IMAGE_FIXTURE).length).toBeGreaterThan(0)
  })
})
