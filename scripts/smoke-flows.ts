/**
 * Live smoke for one flow: runs it against the real model and prints what came back.
 *
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts profileIngest tests/fixtures/tom-resume.txt
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts jobInterpret
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts formParse text
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts formParse image
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts answerDraft
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts clarifyDraft
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts feedbackDistill
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts story
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts interview
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts reconcile
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts process "<company>" "<role>"
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts brief <process-transcript.txt> [stageOrder]
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts mock <process-transcript.txt> [stageOrder]
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts take-home "<company>" "<role>" <brief.txt>
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts assignment <file.pdf>
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts cover-letter [no-story]
 * npx tsx --env-file=.env.local scripts/smoke-flows.ts letterhead
 *
 * This spends a real API call, so it is a thing you run deliberately — the unit suite
 * never touches the network. `--env-file` is what supplies ANTHROPIC_API_KEY for every structured
 * call, and GEMINI_API_KEY for the grounded search the process and take-home runs make.
 *
 * No top-level await: tsx compiles this to CJS, where it is a syntax error.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { parseAshby } from '../src/adapters/ashby'
import { runProfileIngest } from '../src/ai/flows/profileIngest'
import { runJobInterpret } from '../src/ai/flows/jobInterpret'
import { runFormParse } from '../src/ai/flows/formParse'
import { runAnswerDraft } from '../src/ai/flows/answerDraft'
import { runClarifyDraft } from '../src/ai/flows/clarifyDraft'
import { runFeedbackDistill } from '../src/ai/flows/feedbackDistill'
import { runInterviewInterpret } from '../src/ai/flows/interviewInterpret'
import { runReconcileFacts } from '../src/ai/flows/reconcileFacts'
import { runPrepBrief } from '../src/ai/flows/prepBrief'
import { runMockTurn } from '../src/ai/flows/mockTurn'
import { runMockDebrief } from '../src/ai/flows/mockDebrief'
import { runAssignmentTranscribe } from '../src/ai/flows/assignmentTranscribe'
import { runLetterheadFill } from '../src/ai/flows/letterheadFill'
import { describeStage } from '../src/ai/prompts/mockTurn'
import { utcToday } from '../src/lib/dates'
import { mergeStory } from '../src/lib/profileMerge'
import { researchProcess, type GatherTrace } from '../src/lib/research/pipeline'
import { researchTakeHome } from '../src/lib/research/takeHome'
import {
  placeRound,
  practiceMode,
  reportedQuestions,
  type ReportedQuestion,
  type StagePlacement,
} from '../src/lib/practice'
import { normalizeWs } from '../src/lib/research/quotes'
import { roleFamily } from '../src/lib/research/roleFamily'
import { cutBrief, MAX_PDF_BYTES, MIN_BRIEF_CHARS } from '../src/lib/assignment'
import { letterProblems } from '../src/lib/letter/guard'
import {
  LETTER_WORD_CEILING,
  LETTER_WORD_TARGET,
  todayIso,
} from '../src/lib/letter/letterhead'
import { renderLetterPdf } from '../src/lib/letter/pdf'
import { callClaude } from '../src/ai/claude'
import type { StructuredCall } from '../src/ai/model'
import type {
  AnswerDraftOut,
  ClarifyDraftOut,
  FeedbackDistillOut,
  FormParseOut,
  InterviewInterpretOut,
  JobInterpretOut,
  LetterheadFillOut,
  MockDebriefOut,
  MockTurnOut,
  ProfileIngestOut,
  ReconcileOut,
} from '../src/ai/schemas'
import { countUnits } from '../src/lib/countText'
import type {
  Cited,
  ClarifyAnswer,
  Fact,
  InterviewRound,
  Letterhead,
  MockTurn,
  ParsedJob,
  PracticeMode,
  PrepBrief,
  ProcessMap,
  ProcessStage,
  Profile,
  Question,
  Quoted,
  RoundType,
  TakeHomeGuide,
} from '../src/lib/types'
import {
  TOM_FACTS,
  ASHBY_FIXTURE,
  ASHBY_JOB_ID,
  FORM_TEXT_FIXTURE,
  FORM_IMAGE_FIXTURE,
  MARRAM,
  MARRAM_JD,
  MARRAM_QUESTION,
  TOM_STANDARD_ANSWERS,
  TOM_VOICE_RULES,
  FEEDBACK_DRAFT,
  FEEDBACK_FINAL,
  FEEDBACK_EXISTING,
  FOUNDING_ENGINEER_JD,
  MARK_FACTS,
  FOUNDING_ENGINEER,
  COVER_LETTER_QUESTION,
  MARK_STANDARD_ANSWERS,
  MARK_VOICE_RULES,
  LAUNCH_STORY,
  STORY_QUESTION,
  INTERVIEW_NOTICE,
  TOM_BLURB,
  HELD_CLAIM,
  PLANTED_CLAIM,
  PROSE_ANSWERS,
  CODING_ANSWERS,
  TOM_LETTERHEAD,
  TOM_LETTER,
  TOM_LETTER_STORY,
} from './eval/inputs'

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * The one thing worth checking mechanically: a fact whose sourceSnippet is not actually
 * in the input is a fabricated fact, which is the failure this whole product exists to
 * avoid. Whitespace is normalised on both sides — a model re-wrapping a line is fine.
 */
function report(out: ProfileIngestOut, input: string): void {
  const haystack = collapse(input)
  let grounded = 0

  console.log(`\nfacts (${out.facts.length})`)
  for (const fact of out.facts) {
    const snippet = collapse(fact.sourceSnippet)
    const found = snippet !== '' && haystack.includes(snippet)
    if (found) grounded += 1
    console.log(`  ${fact.id}  [${fact.tags.join(', ')}] ${fact.claim}`)
    const verdict = found ? 'source ok' : 'SOURCE NOT IN INPUT'
    console.log(`      ${verdict}: ${JSON.stringify(fact.sourceSnippet)}`)
  }

  console.log('\nstandardAnswers')
  for (const [key, value] of Object.entries(out.standardAnswers)) {
    console.log(`  ${key}: ${value}`)
  }

  // The letterhead's first source. A blank is the honest answer for a document that does not
  // state the field, so it is printed as one rather than left off.
  console.log('\ncontact')
  for (const [key, value] of Object.entries(out.contact)) {
    console.log(`  ${key}: ${value || '(not stated)'}`)
  }

  console.log(`\ngaps (${out.gaps.length})`)
  for (const gap of out.gaps) console.log(`  - ${gap}`)

  console.log(`\n${grounded}/${out.facts.length} facts carry a snippet found verbatim in the input`)
}

const POSTURES = new Set(['escape-clause', 'explicit', 'silent'])

/**
 * The two things worth checking mechanically. Every gate must carry one of the three
 * posture labels — an unlabelled gate is a gate the UI cannot render as a decision. And the
 * advisory must be present exactly when a gate is genuinely unmet (met=no, posture explicit
 * or silent): a missing advisory there hides a skip, and a stray one on a clean role is noise.
 */
function reportJob(out: JobInterpretOut): void {
  console.log(`\ncompany: ${out.company}`)
  console.log(`role: ${out.role}`)

  console.log(`\nroleFacts (${out.roleFacts.length})`)
  for (const fact of out.roleFacts) console.log(`  - ${fact}`)

  let allLabelled = true
  console.log(`\ngates (${out.gates.length})`)
  for (const gate of out.gates) {
    if (!POSTURES.has(gate.posture)) allLabelled = false
    const label = POSTURES.has(gate.posture) ? gate.posture : `UNLABELLED(${gate.posture})`
    console.log(`  [met=${gate.met}, ${label}] ${gate.requirement}`)
    console.log(`      note: ${JSON.stringify(gate.note)}`)
  }

  console.log(`\nthemes: ${out.themes.join(', ')}`)
  console.log(`scope: ${out.scope}`)
  console.log(`\nadvisory: ${out.advisory.trim() ? JSON.stringify(out.advisory) : '(none)'}`)

  const unmet = out.gates.some(
    (g) => g.met === 'no' && (g.posture === 'explicit' || g.posture === 'silent'),
  )
  const hasAdvisory = out.advisory.trim() !== ''
  console.log('\nchecks')
  console.log(`  every gate carries a posture label: ${allLabelled ? 'ok' : 'FAILED'}`)
  console.log(
    `  advisory present iff a gate is unmet: ${unmet === hasAdvisory ? 'ok' : 'FAILED'}` +
      ` (unmet=${unmet}, advisory=${hasAdvisory})`,
  )
}

/**
 * The two things worth checking mechanically. A limit must carry a unit and a unit a limit
 * — half a constraint renders as nothing the writer can aim at. And when the form arrived
 * as text, every limit the model reports has to appear in that text: a limit that is not
 * in the form is an invented one, which is exactly what this prompt is written to prevent.
 * A screenshot cannot be checked that way, so those lines print for the eye instead.
 */
function reportForm(out: FormParseOut, input?: string): void {
  console.log(`\nquestions (${out.questions.length})`)
  let pairsOk = true
  let grounded = true

  for (const { q, constraints } of out.questions) {
    const { limit, unit, type, required } = constraints
    const shown = limit === undefined && unit === undefined ? 'no limit' : `${limit} ${unit}`
    console.log(`  [${type}${required ? ', required' : ''}] ${q}`)
    console.log(`      limit: ${shown}`)
    if ((limit === undefined) !== (unit === undefined)) {
      pairsOk = false
      console.log('      HALF A CONSTRAINT: a limit and a unit only mean something together')
    }
    if (input && limit !== undefined && !input.includes(String(limit))) {
      grounded = false
      console.log(`      LIMIT NOT IN THE FORM: ${limit} appears nowhere in the pasted text`)
    }
  }

  console.log(`\nscope: ${out.scope}`)
  console.log(`scopeEvidence: ${JSON.stringify(out.scopeEvidence)}`)

  console.log('\nchecks')
  console.log(`  every limit carries a unit: ${pairsOk ? 'ok' : 'FAILED'}`)
  console.log(`  scopeEvidence is not empty: ${out.scopeEvidence.trim() ? 'ok' : 'FAILED'}`)
  if (input) {
    console.log(`  every limit appears in the form: ${grounded ? 'ok' : 'FAILED'}`)
    // The evidence usually stitches two places in the form together, joined by whatever
    // punctuation the model reached for ("A ... B", "A; B"), so it is split on those and
    // each fragment checked on its own. Splitting can only make the check more permissive
    // about the joins, never about the words: every piece still has to be in the form.
    const haystack = collapse(input)
    const quoted = out.scopeEvidence
      .split(/\s*(?:\.\.\.|…|;|\n)\s*/)
      .map(collapse)
      .filter((fragment) => fragment.length > 12)
      .every((fragment) => haystack.includes(fragment))
    console.log(`  scopeEvidence quoted from the form: ${quoted ? 'ok' : 'NOT IN INPUT'}`)
  }
}

/**
 * The three checks that ARE the product. A claimSpan the UI cannot find in the text renders
 * as no underline at all, so an uncited claim reads as a cited one. A factId naming no fact
 * is a citation that leads nowhere — worse than none, because it looks verified. And a limit
 * is the one number an application form enforces on the candidate's behalf. The flow already
 * guards all three; this is the check that the guard is checking the real thing.
 */
function reportDraft(out: AnswerDraftOut, question: Question, facts: Fact[]): void {
  console.log(`\nanswer:\n${out.text}\n`)

  const { limit, unit } = question.constraints
  const count = limit !== undefined && unit !== undefined ? countUnits(out.text, unit) : undefined

  console.log(`citations (${out.citations.length})`)
  const known = new Map(facts.map((f) => [f.id, f.claim]))
  let spansOk = true
  let idsOk = true
  for (const { claimSpan, factId } of out.citations) {
    const inText = out.text.includes(claimSpan)
    const real = known.has(factId)
    if (!inText) spansOk = false
    if (!real) idsOk = false
    console.log(`  ${factId} -> ${JSON.stringify(claimSpan)}`)
    console.log(`      span in the answer: ${inText ? 'ok' : 'NOT IN THE ANSWER'}`)
    console.log(`      fact: ${real ? known.get(factId) : 'NO SUCH FACT'}`)
  }

  console.log(`\naskHuman (${out.askHuman.length})`)
  for (const ask of out.askHuman) console.log(`  ${ask.question}\n      why: ${ask.why}`)

  console.log('\nchecks')
  console.log(`  every claimSpan is verbatim in the answer: ${spansOk ? 'ok' : 'FAILED'}`)
  console.log(`  every factId names a provided fact: ${idsOk ? 'ok' : 'FAILED'}`)
  if (count !== undefined) {
    console.log(`  within the limit: ${count <= limit! ? 'ok' : 'FAILED'} (${count}/${limit} ${unit})`)
  }
  console.log(`  something is cited or something is asked: ${out.citations.length + out.askHuman.length > 0 ? 'ok' : 'FAILED'}`)
}

async function smokeAnswerDraft(): Promise<void> {
  console.log(
    `answerDraft: "${MARRAM_QUESTION.q}" (${MARRAM_QUESTION.constraints.limit} ${MARRAM_QUESTION.constraints.unit} max)` +
      ` x ${TOM_FACTS.length} facts`,
  )
  const out = await runAnswerDraft({
    question: MARRAM_QUESTION,
    parsed: MARRAM,
    jdText: MARRAM_JD,
    today: utcToday(),
    facts: TOM_FACTS,
    standardAnswers: TOM_STANDARD_ANSWERS,
    voiceRules: TOM_VOICE_RULES,
    humanAnswers: [],
    clarifyAnswers: [],
  })
  reportDraft(out, MARRAM_QUESTION, TOM_FACTS)
}

/**
 * The two things worth checking mechanically. A rule with no evidence is a claim the profile
 * editor cannot trace back to the edit it came from, and an empty rule string is nothing a
 * future draft can follow. The schema already caps the list at three; this run exists to see
 * that an edit which plainly cuts openers and swaps adjectives for numbers yields at least
 * one sensible, evidenced rule rather than none.
 */
function reportFeedback(out: FeedbackDistillOut): void {
  console.log(`\nrules (${out.rules.length})`)
  let evidenced = true
  for (const { rule, evidence } of out.rules) {
    if (!rule.trim() || !evidence.trim()) evidenced = false
    console.log(`  - ${rule}`)
    console.log(`      evidence: ${JSON.stringify(evidence)}`)
  }

  console.log('\nchecks')
  console.log(`  at least one rule was learned: ${out.rules.length >= 1 ? 'ok' : 'NONE LEARNED'}`)
  console.log(`  no more than three rules: ${out.rules.length <= 3 ? 'ok' : 'FAILED'}`)
  console.log(`  every rule carries rule text and evidence: ${evidenced ? 'ok' : 'FAILED'}`)
}

async function smokeFeedbackDistill(): Promise<void> {
  console.log(
    `feedbackDistill: a ${FEEDBACK_DRAFT.length}-char draft vs a ${FEEDBACK_FINAL.length}-char` +
      ` human edit that cut the openers and adjectives`,
  )
  reportFeedback(
    await runFeedbackDistill({
      draft: FEEDBACK_DRAFT,
      final: FEEDBACK_FINAL,
      existingRules: FEEDBACK_EXISTING,
    }),
  )
}

async function smokeFormParse(mode: string): Promise<void> {
  if (mode === 'image') {
    const base64 = readFileSync(FORM_IMAGE_FIXTURE).toString('base64')
    console.log(`formParse: screenshot of an Ashby form (${base64.length} base64 chars)`)
    reportForm(await runFormParse({ images: [{ base64, mime: 'image/png' }] }))
    return
  }
  const text = readFileSync(FORM_TEXT_FIXTURE, 'utf8')
  console.log(`formParse: pasted form text (${text.length} chars)`)
  reportForm(await runFormParse({ text, images: [] }), text)
}

async function smokeProfileIngest(file: string): Promise<void> {
  const input = readFileSync(file, 'utf8')
  console.log(`profileIngest: ${file} (${input.length} chars)`)
  report(await runProfileIngest({ pastedText: input }), input)
}

async function smokeJobInterpret(): Promise<void> {
  const board: unknown = JSON.parse(readFileSync(ASHBY_FIXTURE, 'utf8'))
  const { jdText } = parseAshby(board, ASHBY_JOB_ID)
  console.log(`jobInterpret: recorded Ashby posting (${jdText.length} chars) x ${TOM_FACTS.length} facts`)
  reportJob(await runJobInterpret({ jdText, today: utcToday(), facts: TOM_FACTS }))
}

// ---- clarifyDraft: the depth fix -----------------------------------------------------
// A founding-product-engineer role and a candidate who could lead the answer from several
// different strengths — which is exactly what the clarify step exists to resolve before the
// draft is written. Everything here is fictional: no real person, company, or project, and
// no PII. The candidate is a Mark-style founder/product engineer (iOS + WebGL + on-device AI,
// a video-platform backend internship, a UN exhibition) — a profile deep enough that a draft
// which merely lists it reads very differently from one that positions it for THIS role.

/**
 * Prints the positioning round and checks the one thing that is not a shape: every
 * recommended option is a real option. Returns the recommended choice for each question as a
 * ClarifyAnswer, which is what a human who accepted every default would send back — the input
 * the WITH-positioning draft then runs on.
 */
function reportClarify(out: ClarifyDraftOut): ClarifyAnswer[] {
  console.log(`\nclarify questions (${out.questions.length})`)
  let recommendedOk = true
  const chosen: ClarifyAnswer[] = []

  for (const q of out.questions) {
    const values = new Set(q.options.map((o) => o.value))
    const real = values.has(q.recommended)
    if (!real) recommendedOk = false
    console.log(`\n  ${q.id}  ${q.question}`)
    console.log(`      why: ${q.why}`)
    console.log(`      multiple: ${q.allowMultiple}  other: ${q.allowOther}`)
    for (const o of q.options) {
      const mark = o.value === q.recommended ? ' ← recommended' : ''
      console.log(`      - [${o.value}] ${o.label}${mark}`)
    }
    if (!real) console.log(`      RECOMMENDED NOT AN OPTION: ${JSON.stringify(q.recommended)}`)
    chosen.push({ id: q.id, question: q.question, answer: [q.recommended] })
  }

  console.log('\nchecks')
  console.log(`  1 to 4 questions returned: ${out.questions.length >= 1 && out.questions.length <= 4 ? 'ok' : 'FAILED'} (${out.questions.length})`)
  console.log(`  every recommended option is a real option: ${recommendedOk ? 'ok' : 'FAILED'}`)
  return chosen
}

async function smokeClarifyDraft(): Promise<void> {
  console.log(
    `clarifyDraft: "${COVER_LETTER_QUESTION.q}" for ${FOUNDING_ENGINEER.role} @ ${FOUNDING_ENGINEER.company}` +
      ` x ${MARK_FACTS.length} facts`,
  )
  const clarify = await runClarifyDraft({
    question: COVER_LETTER_QUESTION,
    jdText: FOUNDING_ENGINEER_JD,
    today: utcToday(),
    facts: MARK_FACTS,
    standardAnswers: MARK_STANDARD_ANSWERS,
    clarifyAnswers: [],
  })
  const chosen = reportClarify(clarify)

  const drive = (clarifyAnswers: ClarifyAnswer[]) =>
    runAnswerDraft({
      question: COVER_LETTER_QUESTION,
      parsed: FOUNDING_ENGINEER,
      jdText: FOUNDING_ENGINEER_JD,
      today: utcToday(),
      facts: MARK_FACTS,
      standardAnswers: MARK_STANDARD_ANSWERS,
      voiceRules: MARK_VOICE_RULES,
      humanAnswers: [],
      clarifyAnswers,
    })

  console.log('\n\n=== draft WITHOUT positioning (the shallow path) ===')
  reportDraft(await drive([]), COVER_LETTER_QUESTION, MARK_FACTS)

  console.log('\n\n=== draft WITH the recommended positioning (the deep path) ===')
  console.log('chose: ' + chosen.map((c) => `${c.id}=${c.answer.join('/')}`).join(', '))
  reportDraft(await drive(chosen), COVER_LETTER_QUESTION, MARK_FACTS)
}

/**
 * Task 28 end to end, and the only check that matters is a reading one: the SAME question
 * drafted twice, once from the fact bank alone and once after the candidate tells the story
 * behind it. In between, the telling goes through the real ingest and the real merge — so the
 * second draft is citing fact ids that did not exist when the first one ran, with snippets
 * that are the candidate's own words.
 *
 * Three model calls. Run it when the answer-side behaviour is what is in doubt.
 */
async function smokeStory(): Promise<void> {
  const stored: Profile = {
    facts: MARK_FACTS,
    standardAnswers: MARK_STANDARD_ANSWERS,
    voiceRules: MARK_VOICE_RULES.map((rule) => ({ rule, evidence: '', createdAt: '2026-08-01T00:00:00.000Z' })),
    gaps: ['no dates on the build club', 'no link to the UN installation'],
  }

  const drive = (facts: Fact[], story?: string) =>
    runAnswerDraft({
      question: STORY_QUESTION,
      parsed: FOUNDING_ENGINEER,
      jdText: FOUNDING_ENGINEER_JD,
      today: utcToday(),
      facts,
      standardAnswers: stored.standardAnswers,
      voiceRules: MARK_VOICE_RULES,
      humanAnswers: [],
      clarifyAnswers: [],
      story,
    })

  console.log(`story: "${STORY_QUESTION.q}" (${STORY_QUESTION.constraints.limit} words max)`)

  console.log('\n\n=== BEFORE — drafted from the fact bank alone ===')
  reportDraft(await drive(stored.facts), STORY_QUESTION, stored.facts)

  console.log('\n\n=== the telling, run through profileIngest ===')
  console.log(LAUNCH_STORY)
  const ingested = await runProfileIngest({ pastedText: LAUNCH_STORY })
  report(ingested, LAUNCH_STORY)

  const merged = mergeStory(stored, ingested)
  const learned = merged.facts.slice(stored.facts.length)
  console.log(`\nmerged: ${stored.facts.length} facts -> ${merged.facts.length} (${learned.length} new)`)
  for (const fact of learned) console.log(`  ${fact.id}: ${fact.claim}`)
  console.log(`  gaps kept: ${JSON.stringify(merged.gaps)}`)
  console.log(
    `  existing ids untouched: ${merged.facts.slice(0, stored.facts.length).every((f, i) => f.id === stored.facts[i].id) ? 'ok' : 'FAILED'}`,
  )

  console.log('\n\n=== AFTER — drafted with the telling, against the profile it just grew ===')
  const after = await drive(merged.facts, LAUNCH_STORY)
  reportDraft(after, STORY_QUESTION, merged.facts)

  const newIds = new Set(learned.map((f) => f.id))
  const onNew = after.citations.filter((c) => newIds.has(c.factId))
  console.log(`\n  citations onto facts learned from the story: ${onNew.length}/${after.citations.length}`)
  for (const c of onNew) console.log(`    ${c.factId} -> ${JSON.stringify(c.claimSpan)}`)
}


// ---- interview: the notice, then the brief written for the round it turned out to be -----

/**
 * The one thing worth checking mechanically on the notice: a relative date is not a date. The
 * notice above says "next Thursday" and nothing else, so either `datetime` is null and an
 * askHuman entry says which Thursday, or the model has invented a date on somebody's calendar.
 */
function reportInterview(out: InterviewInterpretOut): void {
  console.log(`\nroundType: ${out.roundType}`)
  console.log(`datetime: ${out.datetime ?? '(null — not stated)'}`)
  console.log(`people: ${out.people.join(', ') || '(none named)'}`)

  console.log(`\naskHuman (${out.askHuman.length})`)
  for (const ask of out.askHuman) console.log(`  ${ask.question}\n      why: ${ask.why}`)

  console.log('\nchecks')
  console.log(`  read as a recruiter screen: ${out.roundType === 'recruiter-screen' ? 'ok' : `NO (${out.roundType})`}`)
  console.log(`  no date invented from "next Thursday": ${out.datetime === null ? 'ok' : `INVENTED (${out.datetime})`}`)
  console.log(`  something was asked rather than guessed: ${out.askHuman.length > 0 ? 'ok' : 'NOTHING ASKED'}`)
}

/**
 * The brief's own claim, checked: five sections, none of them empty, and every angle and
 * rehearsal line traceable to a fact that was actually provided. An angle naming no fact id is
 * the failure this prompt is written to prevent — a brief that invents an experience for the
 * candidate to tell is worse than no brief. A citation is the second such claim: `citeReported`
 * has already dropped anything that did not check out, so the two citation lines below are the
 * guard's receipt — a NOT here means the guard did not run, not that the model misbehaved.
 */
function reportBrief(
  out: Omit<PrepBrief, 'basis'>,
  facts: Fact[],
  reported: ReportedQuestion[] = [],
): void {
  console.log(`\nlikelyTopics (${out.likelyTopics.length})`)
  for (const t of out.likelyTopics) console.log(`  - ${t}`)

  console.log(`\nquestionsToPrepare (${out.questionsToPrepare.length})`)
  let cited = 0
  let wordForWord = 0
  for (const { q, angle, sourceId } of out.questionsToPrepare) {
    console.log(`  ${q}`)
    if (sourceId) {
      cited += 1
      // The reported list is the only place a legal sourceId can come from, so it answers both
      // questions at once: who reported it, and whether this is their question or a rewrite.
      const source = reported.find((r) => r.sourceId === sourceId)
      const asked = reported.some(
        (r) => r.sourceId === sourceId && normalizeWs(r.text) === normalizeWs(q),
      )
      if (asked) wordForWord += 1
      console.log(
        source
          ? `      reported by ${source.host} — ${source.url}`
          : `      reported by ${sourceId} — NOT A SOURCE WE HANDED OVER`,
      )
      if (!asked) console.log('      NOT WORD FOR WORD A QUESTION THAT SOURCE REPORTED')
    }
    console.log(`      angle: ${angle}`)
  }

  console.log(`\nquestionsToAsk (${out.questionsToAsk.length})`)
  for (const q of out.questionsToAsk) console.log(`  - ${q}`)

  console.log(`\nfactsToRehearse (${out.factsToRehearse.length})`)
  const claims = facts.map((f) => collapse(f.claim))
  let verbatim = 0
  for (const line of out.factsToRehearse) {
    const quoted = claims.some((c) => c.includes(collapse(line)) || collapse(line).includes(c))
    if (quoted) verbatim += 1
    console.log(`  - ${line}${quoted ? '' : '   [NOT A PROVIDED CLAIM]'}`)
  }

  console.log(`\nredFlags (${out.redFlags.length})`)
  for (const f of out.redFlags) console.log(`  - ${f}`)

  const sections = [
    out.likelyTopics,
    out.questionsToPrepare,
    out.questionsToAsk,
    out.factsToRehearse,
    out.redFlags,
  ]
  const populated = sections.filter((s) => s.length > 0).length
  const ids = new Set(facts.map((f) => f.id))
  const angled = out.questionsToPrepare.filter((q) => [...ids].some((id) => q.angle.includes(id)))

  console.log('\nchecks')
  console.log(`  all five sections populated: ${populated === 5 ? 'ok' : `${populated}/5`}`)
  console.log(`  rehearsal lines quoted from the provided claims: ${verbatim}/${out.factsToRehearse.length}`)
  console.log(`  questions cited to a guide: ${cited}/${out.questionsToPrepare.length} (of ${reported.length} reported)`)
  console.log(`  citations that are that guide's own question, word for word: ${wordForWord}/${cited}`)
  // Informational, not a verdict: the prompt asks for a fact CLUSTER, not an id, and a good
  // angle usually names the claim in words ("the payments service at 99.95%") rather than "f2".
  console.log(`  angles naming a fact id outright: ${angled.length}/${out.questionsToPrepare.length} (informational)`)
}

/**
 * Task 29 end to end, minus the route: the notice read into a round, then the brief written
 * for that round against the posting the record already holds. Two model calls, in the order
 * the route makes them.
 */
async function smokeInterview(): Promise<void> {
  console.log(`interviewInterpret: a ${INTERVIEW_NOTICE.length}-char notice with a relative date`)
  const round = await runInterviewInterpret({ noticeText: INTERVIEW_NOTICE, today: utcToday() })
  reportInterview(round)

  console.log(`\n\n=== prepBrief for a ${round.roundType} at ${MARRAM.company} ===`)
  reportBrief(await runPrepBrief({ roundType: round.roundType, parsed: MARRAM, facts: TOM_FACTS }), TOM_FACTS)
}

const ENTITY_PREFIX = 'entity:'

/** Just the entity tags, so a run can be read at a glance for whether they were written. */
const entityTags = (tags: string[]) => tags.filter((t) => t.toLowerCase().startsWith(ENTITY_PREFIX))

function reportReconcile(out: ReconcileOut, bank: Fact[]): void {
  const claimOf = new Map(bank.map((f) => [f.id, f.claim]))
  const known = new Set(bank.map((f) => f.id))

  console.log(
    `\nchangeset: ${out.adds.length} add / ${out.updates.length} update /` +
      ` ${out.skips.length} skip / ${out.questions.length} question`,
  )

  console.log(`\nadds (${out.adds.length})`)
  for (const add of out.adds) {
    console.log(`  + [${add.tags.join(', ')}] ${add.claim}`)
    console.log(`      from: ${JSON.stringify(add.sourceSnippet)}`)
  }

  console.log(`\nupdates (${out.updates.length})`)
  for (const update of out.updates) {
    const before = claimOf.get(update.id)
    console.log(`  ~ ${update.id} [${update.tags.join(', ')}]`)
    console.log(`      was:  ${before ?? 'NO SUCH FACT IN THE BANK'}`)
    console.log(`      now:  ${update.claim}`)
    // The route refuses this rather than applying it to nothing; here it is worth seeing.
    if (!known.has(update.id)) console.log('      UNKNOWN ID — apply would 400 on this')
  }

  // The route drops a skip whose fact is also being revised — the two rows contradict each
  // other on screen — so the smoke marks them rather than pretending the panel would show them.
  const revised = new Set(out.updates.map((u) => u.id))
  console.log(`\nskips (${out.skips.length})`)
  for (const skip of out.skips) {
    console.log(`  = ${skip.id ?? '(no id)'}: ${skip.reason}`)
    if (skip.id && !known.has(skip.id)) console.log('      UNKNOWN ID')
    if (skip.id && revised.has(skip.id)) console.log('      DROPPED BY THE ROUTE — also revised')
  }

  for (const q of out.questions) {
    console.log(`\n? ${q.id}: ${q.question}`)
    console.log(`    why: ${q.why}`)
    for (const o of q.options) {
      console.log(`    ${o.value === q.recommended ? '*' : ' '} ${o.label} (${o.value})`)
    }
  }

  const tagged = [...out.adds, ...out.updates].filter((c) => entityTags(c.tags).length > 0)
  console.log(
    `\n${tagged.length}/${out.adds.length + out.updates.length} proposed rows carry an entity tag:` +
      ` ${tagged.flatMap((c) => entityTags(c.tags)).join(', ') || '(none)'}`,
  )
}

/**
 * The reconcile path end to end, as the screen runs it: extract the pasted blurb, then read
 * that extraction against a bank that already holds most of it. Two calls, and a third only if
 * the model asks something — in which case its own recommendation is sent back as the answer,
 * which is exactly the shape the panel's "Use my answers" button posts.
 */
async function smokeReconcile(): Promise<void> {
  console.log(`profileIngest: a ${TOM_BLURB.length}-char blurb, against ${TOM_FACTS.length} stored facts`)
  const extraction = await runProfileIngest({ pastedText: TOM_BLURB })
  report(extraction, TOM_BLURB)

  console.log('\n\n=== reconcile ===')
  const out = await runReconcileFacts({ facts: TOM_FACTS, extracted: extraction.facts })
  reportReconcile(out, TOM_FACTS)

  if (out.questions.length === 0) return
  console.log('\n\n=== reconcile again, with the recommended answers ===')
  const answers: ClarifyAnswer[] = out.questions.map((q) => ({
    id: q.id,
    question: q.question,
    answer: [q.recommended],
  }))
  reportReconcile(
    await runReconcileFacts({ facts: TOM_FACTS, extracted: extraction.facts, answers }),
    TOM_FACTS,
  )
}

/**
 * What the five searches came back with, which the finished map no longer says: the query
 * each one ran, whether it came back at all, the observations it made, and the pages behind
 * its grounding chunks. A URL still on `vertexaisearch.cloud.google.com` here is one whose
 * redirect would not resolve — the link works, but nothing downstream knows its host.
 */
function reportGathers(traces: GatherTrace[]): void {
  console.log(`\nqueries (${traces.length})`)
  for (const t of traces) console.log(`  ${t.query}`)

  const ok = traces.filter((t) => t.ok).length
  console.log(`\ngathers (${ok}/${traces.length} came back)`)
  for (const t of traces) {
    console.log(`\n  ${t.ok ? 'ok' : 'FAILED'}: ${t.query}`)
    for (const note of t.notes) console.log(`    - ${note}`)
    for (const url of t.urls) console.log(`    @ ${url}`)
  }
}

function reportProcess(map: ProcessMap, reads: { attempted: number; landed: number }): void {
  console.log(`\nsources (${map.sources.length})`)
  for (const s of map.sources) {
    console.log(`  ${s.id}  ${s.host}  ${s.kind}  ${s.fetched ? 'fetched' : 'link'}  ${s.title}`)
  }

  console.log(`\nguides (${map.guides.length})`)
  for (const g of map.guides) {
    console.log(`\n  ${g.sourceId}${g.stale ? '  (stale)' : ''}`)
    for (const t of g.takeaways) console.log(`    - ${t}`)
    for (const q of g.questionsReported) console.log(`    ? ${q}`)
    for (const q of g.quotes) console.log(`    " ${q}`)
  }

  // The two numbers that say whether the guides channel worked: how far down the ranked list
  // the run had to go, and how much of it came back as something to digest.
  console.log(`\nreads attempted: ${reads.attempted}, digests landed: ${reads.landed}`)

  console.log('\n\n=== the map ===')
  console.log(JSON.stringify(map, null, 2))
}

/**
 * The whole research pipeline, for a company and a role named on the command line — the same
 * function the route runs, with a posting it never had. This one is expensive twice over: six
 * or more model calls, and a dozen live reads of Reddit, Hacker News and whatever the searches
 * turned up. Run it deliberately, and read what it prints against what the map claims.
 */
async function smokeProcess(company: string, role: string): Promise<void> {
  console.log(`process: ${company} — ${role}`)
  // The posting the route would have parsed, reduced to the two fields the research uses. The
  // rest is empty on purpose: this is the map a person gets before anyone has read the JD.
  const parsed: ParsedJob = {
    company, role, roleFacts: [], gates: [], themes: [], scope: 'per-application', advisory: '',
  }
  let reads = { attempted: 0, landed: 0 }
  const map = await researchProcess({
    company, role, jdRaw: '', parsed,
    onGathers: reportGathers,
    onReads: (counts) => { reads = counts },
  })
  reportProcess(map, reads)
}


// ---- brief & mock: a real researched stage, practised ------------------------------------
// Both modes read one of the saved `process` transcripts under
// docs/superpowers/smoke/2026-09-03-process-map/ rather than researching again: that run cost
// six model calls and a dozen live fetches, and the map it produced is the input these two
// flows were designed against. The candidate is TOM_FACTS — the same eight fictional claims
// the interview smoke uses, chosen because they carry numbers and dates a debrief can actually
// check an answer against, and because none of the three postings is his. A fact bank that does
// not fit the role is the ordinary case, and it is what makes the amber items worth reading.

/** What both modes need out of a saved transcript, worked out once. */
interface SmokeRound {
  company: string
  role: string
  map: ProcessMap
  parsed: ParsedJob
  stage: ProcessStage
  placement: StagePlacement
  roundType: RoundType
  mode: PracticeMode
}

/**
 * Reads a saved process run and stands a round up on one of its stages. The transcript's first
 * line is `process: {company} — {role}` and its map is the JSON after the `=== the map ===`
 * line; nothing else in the file matters here.
 */
function setUpRound(file: string, stageOrder: number): SmokeRound {
  const text = readFileSync(file, 'utf8')
  // Lazy on the company so a role containing an em dash still lands in the second group; a
  // company containing one would not, and there is no such company in the three saved runs.
  const header = /^process:\s*(.+?)\s+—\s+(.+)$/.exec(text.split('\n', 1)[0].trim())
  if (!header) throw new Error(`${file}: the first line is not "process: {company} — {role}"`)
  const marker = text.indexOf('=== the map ===')
  if (marker < 0) throw new Error(`${file}: there is no "=== the map ===" line`)
  // Our own output, read back: a cast rather than a validator, because the only thing that
  // writes this file is smokeProcess above, and a file that is not one fails on the first field.
  const map = JSON.parse(text.slice(text.indexOf('{', marker))) as ProcessMap

  const [, company, role] = header
  const stage = map.stages.find((s) => s.order === stageOrder)
  if (!stage) throw new Error(`${file}: no stage ${stageOrder} — the map has ${map.stages.length}`)
  // A take-home round exists now, but it is not practised: the round page mounts no Practice
  // section for one and the mock route refuses it, so `brief` and `mock` have nothing to run
  // against this stage. The throw stays for that product reason rather than the type one it
  // used to carry — RoundType and StageKind now have the same members, so `stage.kind` is
  // assignable on the next line whether this narrowing happens or not.
  if (stage.kind === 'take-home') {
    throw new Error(
      `stage ${stageOrder} is the take-home — a take-home round is not practised; use smoke-flows take-home`,
    )
  }
  const roundType: RoundType = stage.kind

  // The posting the route would have parsed, reduced to the two fields the practice reads —
  // the same minimal ParsedJob smokeProcess builds, for the same reason.
  const parsed: ParsedJob = {
    company, role, roleFacts: [], gates: [], themes: [], scope: 'per-application', advisory: '',
  }

  // A round claims the FIRST unclaimed stage of its kind, which is how the product behaves: the
  // third coding round is the third coding stage. So practising stage 4 of a loop with three
  // technical stages before it means logging those three first — otherwise `stageOrder 4` would
  // quietly hand back stage 2 and the run would be filed under a stage it never used.
  const before = map.stages.filter((s) => s.kind === stage.kind && s.order < stage.order).length
  const rounds: InterviewRound[] = Array.from({ length: before + 1 }, (_, i) => ({
    id: `r${i + 1}`,
    noticeRaw: '',
    roundType,
    people: [],
    chat: [],
    createdAt: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }))
  const placement = placeRound(rounds[rounds.length - 1], rounds, map)
  if (!placement || placement.stage.order !== stage.order) {
    throw new Error(
      `the round landed on ${placement ? `stage ${placement.stage.order}` : 'no stage'}, not ${stageOrder}`,
    )
  }

  return {
    company, role, map, parsed, stage, placement, roundType,
    mode: practiceMode(stage.kind, roleFamily(role)),
  }
}

/**
 * Two-way, case-insensitive containment: a debrief may quote the whole sentence or the clause
 * inside it, and a candidate writes "I cut p99…" where the fact reads "Cut p99…". This is the
 * smoke's own judgment, not the guard's — guardDebrief's substring test is case-sensitive and
 * is checked separately below. Only the planted claim uses this, where a hit either direction is
 * the right answer; for the held claim the direction is the whole question, so it is tested there.
 */
const overlaps = (a: string, b: string): boolean => {
  const x = normalizeWs(a).toLowerCase()
  const y = normalizeWs(b).toLowerCase()
  return x.includes(y) || y.includes(x)
}

/** A model turn as the route stores it: `sourceId` omitted rather than written as undefined. */
const asTurn = (out: MockTurnOut): MockTurn => ({
  role: 'model',
  text: out.say,
  kind: out.kind,
  ...(out.sourceId ? { sourceId: out.sourceId } : {}),
  at: new Date().toISOString(),
})

/**
 * The session as the round page would show it, then the debrief with its amber items marked —
 * amber being the one thing on that page only the candidate can settle. The checks at the end
 * are the two the planted sentences make possible: the claim the bank does not hold has to be
 * flagged, and the claim it does hold must not be.
 */
function reportMock(
  transcript: MockTurn[],
  debrief: MockDebriefOut,
  mode: PracticeMode,
  facts: Fact[],
  reported: ReportedQuestion[],
): void {
  console.log(`\ntranscript (${transcript.length} turns)`)
  for (const turn of transcript) {
    if (turn.role === 'model') {
      const source = turn.sourceId ? reported.find((r) => r.sourceId === turn.sourceId) : undefined
      const cite = turn.sourceId
        ? source
          ? `  · reported by ${source.host} (${turn.sourceId})`
          : `  · cites ${turn.sourceId} — NOT A SOURCE WE HANDED OVER`
        : ''
      console.log(`\n  Interviewer (${turn.kind ?? 'unlabelled'})${cite}`)
    } else {
      console.log('\n  You')
    }
    for (const line of turn.text.split('\n')) console.log(`      ${line}`)
  }

  console.log('\n\ndebrief')
  console.log(`\n  overall\n      ${debrief.overall}`)

  let amber = 0
  debrief.answers.forEach((answer, i) => {
    console.log(`\n  answer ${i + 1}: ${answer.question}`)
    for (const l of answer.landed) console.log(`      landed: ${l}`)
    for (const v of answer.vague) console.log(`      vague:  ${v}`)
    for (const u of answer.unsupported) {
      amber += 1
      console.log(`      AMBER:  ${JSON.stringify(u.said)}`)
      console.log(`              why: ${u.why}`)
    }
  })

  if (debrief.code) {
    console.log('\n  read, not run')
    for (const s of debrief.code.strengths) console.log(`      strength: ${s}`)
    for (const g of debrief.code.gaps) console.log(`      gap:      ${g}`)
  }

  console.log(`\n  rehearse (${debrief.rehearse.length})`)
  const claims = facts.map((f) => normalizeWs(f.claim))
  let quoted = 0
  for (const line of debrief.rehearse) {
    const known = claims.includes(normalizeWs(line))
    if (known) quoted += 1
    console.log(`      - ${line}${known ? '' : '   [NOT A PROVIDED CLAIM]'}`)
  }

  const said = debrief.answers.flatMap((a) => a.unsupported.map((u) => u.said))
  // guardDebrief's own test, run again from outside: normalised, case-sensitive, substring.
  const typed = normalizeWs(
    transcript.filter((t) => t.role === 'user').map((t) => t.text).join('\n'),
  )
  const verbatim = said.filter((s) => typed.includes(normalizeWs(s))).length

  // The held claim needs a sharper test than `overlaps`. Two-way containment cannot tell the two
  // directions apart, and only one of them is a fault: an amber quoting the held claim itself is
  // the guard failing, while an amber quoting a longer sentence that happens to carry the held
  // claim is the model flagging the rest of that sentence — which is its job. The old check called
  // both FALSE POSITIVE, which is how a reader learns to skip the line.
  const held = normalizeWs(HELD_CLAIM).toLowerCase()
  const ambers = said.map((s) => normalizeWs(s).toLowerCase())
  const flagged = ambers.some((s) => held.includes(s))
  const wrapping = ambers.filter((s) => s !== held && s.includes(held)).length

  console.log('\nchecks')
  console.log(`  amber sentences quoted verbatim from what the candidate typed: ${verbatim}/${said.length}`)
  console.log(`  rehearsal lines quoted from the provided claims: ${quoted}/${debrief.rehearse.length}`)
  console.log(`  the claim the bank does not hold was flagged: ${said.some((s) => overlaps(s, PLANTED_CLAIM)) ? 'ok' : 'MISSED'}`)
  console.log(
    `  the claim the bank does hold was not flagged: ${flagged ? 'FALSE POSITIVE: the held claim itself was flagged' : 'ok'}`,
  )
  if (wrapping > 0) {
    console.log(
      `      note: ${wrapping} amber ${wrapping === 1 ? 'sentence wraps' : 'sentences wrap'} the held claim — read the why`,
    )
  }
  console.log(
    `  code section present: ${debrief.code ? 'yes' : 'no'}` +
      ` (mode ${mode} — ${mode === 'coding' ? 'expected' : 'expected none'})`,
  )
  console.log(`  answers written: ${debrief.answers.length}, amber items: ${amber}`)
}

/**
 * One brief, written the way the round page writes it: for a stage of a loop somebody really
 * researched, with every question the guides reported handed to the model beside it. One model
 * call. Read it against what the guides actually said — the citations are the point.
 */
async function smokeBrief(file: string, stageOrder: number): Promise<void> {
  const { company, role, map, parsed, stage, placement, roundType } = setUpRound(file, stageOrder)
  const reported = reportedQuestions(map)
  console.log(`brief: ${company} — ${role}`)
  console.log(`  stage ${stage.order} of ${placement.of}: ${stage.name} [${stage.kind}] → round type ${roundType}`)
  console.log(`  ${reported.length} reported questions from ${map.guides.length} guides, ${TOM_FACTS.length} facts in the bank`)
  const brief = await runPrepBrief({ roundType, parsed, facts: TOM_FACTS, stage: placement, reported })
  reportBrief(brief, TOM_FACTS, reported)
}

/**
 * A whole mock session, scripted: start, two fixed answers, end. Four model calls, made against
 * the flows directly — there is no Firestore here, so the route's session, its token and its
 * write order have nothing to act on; what this exercises is the half that talks to the model.
 * The candidate's answers are the same every run on purpose, so two runs of the same stage are
 * comparable and the debrief's amber items are checkable.
 */
async function smokeMock(file: string, stageOrder: number): Promise<void> {
  const { company, role, map, parsed, stage, roundType, mode } = setUpRound(file, stageOrder)
  const reported = reportedQuestions(map)
  // The stage as a session sees it: from the order the session recorded, against the map it was
  // started on. Frozen here because it is frozen there.
  const stageSummary = describeStage(
    roundType,
    { stageOrder: stage.order, researchedAt: map.researchedAt },
    map,
  )
  const answers = mode === 'coding' ? CODING_ANSWERS : PROSE_ANSWERS

  console.log(`mock: ${company} — ${role}`)
  console.log(`  stage ${stage.order}: ${stage.name} [${stage.kind}] → round type ${roundType}, mode ${mode}`)
  console.log(`  ${reported.length} reported questions in the prompt, ${TOM_FACTS.length} facts in the bank`)

  const transcript: MockTurn[] = []
  const ask = (questionsAsked: number): Promise<MockTurnOut> =>
    runMockTurn({
      parsed, stageSummary, reported, facts: TOM_FACTS, mode,
      questionsAsked,
      // A first session: there is nothing earlier to avoid repeating.
      previousQuestions: [],
      transcript,
    })

  // `start` — the first question, with nothing asked yet.
  transcript.push(asTurn(await ask(0)))
  let questionsAsked = 1

  // Two `answer` actions. The candidate's turn goes down first, exactly as the route writes it
  // before it calls anything; here that only means the transcript the next call reads.
  for (const answer of answers) {
    transcript.push({ role: 'user', text: answer, at: new Date().toISOString() })
    const turn = await ask(questionsAsked)
    transcript.push(asTurn(turn))
    if (turn.kind === 'question') questionsAsked += 1
  }

  // `end`.
  const debrief = await runMockDebrief({ parsed, stageSummary, mode, facts: TOM_FACTS, transcript })
  reportMock(transcript, debrief, mode, TOM_FACTS, reported)
}


// ---- take-home: a real company, a written brief, one plan ---------------------------------
// One `researchTakeHome` run — the same function the route runs, with no round and no database
// under it. The company and the role are real, because the half of the guide worth reading is the
// half that comes off the open web. The brief is fictional in every run and always will be: a real
// take-home is somebody's assignment, usually under an NDA, and nothing of the sort belongs in this
// repository. That costs the run nothing, because the brief half of the guide is checked against
// the brief itself — a fictional one checks exactly as well as a real one would.

/**
 * A `Quoted` beside the brief it claims to quote. The guard has already dropped every item whose
 * quote did not check out, so a NOT here means the guard did not run, not that the model
 * misbehaved. Whitespace is normalised on both sides, as the guard normalises it. This is the
 * substring half of what the guard checks and not the whole of it — the guard also drops a quote
 * longer than `QUOTE_CAP`, which is not re-checked here because a quote over the cap is gone from
 * the guide before the smoke is handed one.
 */
function reportQuoted(label: string, items: Quoted[], brief: string): { ok: number; total: number } {
  const haystack = normalizeWs(brief)
  let ok = 0
  console.log(`\n  ${label} (${items.length})`)
  for (const item of items) {
    const quote = normalizeWs(item.quote)
    const verified = quote !== '' && haystack.includes(quote)
    if (verified) ok += 1
    console.log(`    - ${item.text}`)
    console.log(`      ${verified ? 'the brief' : 'NOT IN THE BRIEF'}: ${JSON.stringify(item.quote)}`)
  }
  return { ok, total: items.length }
}

/**
 * A `Cited` beside the sources it names. Two ways to fail: citing nobody, which makes a reported
 * sentence somebody's opinion; and citing an id we never handed over, which is a citation the
 * reader cannot follow. The guard drops the first and rejects the second, so both lines are its
 * receipt.
 */
function reportCited(label: string, items: Cited[], hosts: Map<string, string>): { ok: number; total: number } {
  let ok = 0
  console.log(`\n  ${label} (${items.length})`)
  for (const item of items) {
    const known = item.sourceIds.length > 0 && item.sourceIds.every((id) => hosts.has(id))
    if (known) ok += 1
    console.log(`    - ${item.text}`)
    console.log(
      item.sourceIds.length === 0
        ? '      NOTHING CITED'
        : `      ${item.sourceIds.map((id) => `${id} ${hosts.get(id) ?? 'NOT A SOURCE WE HANDED OVER'}`).join(', ')}`,
    )
  }
  return { ok, total: items.length }
}

/**
 * The guide as the round page would show it, in the page's own order: what the brief asks for,
 * what people report, the plan, the questions for the recruiter, the caveats. The checks at the
 * end are the mechanical half of the quality bar — the three kinds of sentence kept apart, each
 * still carrying what it is supposed to carry. The other half is read by eye.
 */
function reportTakeHome(
  guide: TakeHomeGuide,
  brief: string,
  reads: { attempted: number; landed: number },
): void {
  console.log(`\nsources (${guide.sources.length})`)
  const hosts = new Map(guide.sources.map((s) => [s.id, s.host]))
  for (const s of guide.sources) {
    console.log(`  ${s.id}  ${s.host}  ${s.kind}  ${s.fetched ? 'fetched' : 'link'}  ${s.title}`)
  }

  console.log(`\nwrite-ups digested (${guide.guides.length})`)
  for (const g of guide.guides) {
    console.log(`\n  ${g.sourceId}${g.firstHand ? '  (first-hand)' : ''}${g.stale ? '  (stale)' : ''}`)
    for (const t of g.takeaways) console.log(`    - ${t}`)
    for (const q of g.quotes) console.log(`    " ${q}`)
  }
  // The two numbers that say whether the write-up channel worked at all: how far down the ranked
  // list the run had to go, and how much of it came back as something to digest.
  console.log(`\nreads attempted: ${reads.attempted}, digests landed: ${reads.landed}`)

  console.log('\n\n=== what the brief asks for ===')
  console.log(`\n  task\n      ${guide.brief.task}`)
  const quoted = [
    reportQuoted('timeLimit', guide.brief.timeLimit ? [guide.brief.timeLimit] : [], brief),
    reportQuoted('deliverables', guide.brief.deliverables, brief),
    reportQuoted('constraints', guide.brief.constraints, brief),
    reportQuoted('evaluation', guide.brief.evaluation, brief),
  ]

  console.log('\n\n=== what people report ===')
  const cited = [
    reportCited('tasks', guide.reported.tasks, hosts),
    reportCited('evaluation', guide.reported.evaluation, hosts),
    reportCited('pitfalls', guide.reported.pitfalls, hosts),
    reportCited('time', guide.reported.time, hosts),
  ]

  console.log(`\n\n=== the plan (${guide.plan.length} steps, suggested — cites nothing) ===`)
  guide.plan.forEach((step, i) => {
    console.log(`  ${i + 1}. ${step.step}${step.budget ? `   [${step.budget}]` : ''}`)
  })

  console.log(`\naskRecruiter (${guide.askRecruiter.length})`)
  for (const a of guide.askRecruiter) console.log(`  - ${a}`)

  console.log(`\ncaveats (${guide.caveats.length})`)
  for (const c of guide.caveats) console.log(`  - ${c}`)

  const sum = (rows: { ok: number; total: number }[], key: 'ok' | 'total') =>
    rows.reduce((n, row) => n + row[key], 0)
  const budgeted = guide.plan.filter((s) => s.budget).length

  console.log('\nchecks')
  console.log(`  brief items whose quote is really in the brief: ${sum(quoted, 'ok')}/${sum(quoted, 'total')}`)
  console.log(`  reported items citing only sources we handed over: ${sum(cited, 'ok')}/${sum(cited, 'total')}`)
  console.log(`  brief.task written: ${guide.brief.task.trim() ? 'ok' : 'EMPTY'}`)
  console.log(`  plan steps within the cap of 12: ${guide.plan.length <= 12 ? 'ok' : `FAILED (${guide.plan.length})`}`)
  console.log(`  plan steps carrying a budget: ${budgeted}/${guide.plan.length}`)
  console.log(`  grounded: ${guide.grounded ? 'yes' : 'no — drawn from the brief alone'}`)
  console.log(`  planned from ${guide.plannedFrom} at ${guide.plannedAt}`)
}

/**
 * The whole take-home research run, for a company, a role and a brief named on the command line.
 * Expensive twice over, like the process map it borrows its pipeline from: four grounded calls, up
 * to twelve live reads, six digests and one synthesis, about a minute. Run it deliberately, and
 * read what it prints against what the guide claims.
 */
async function smokeTakeHome(company: string, role: string, file: string): Promise<void> {
  // The route hands `researchTakeHome` whatever `briefInUse` gives it: cut at MAX_BRIEF_CHARS, and
  // refused under MIN_BRIEF_CHARS before the run is started at all. There is no route here, so the
  // smoke applies both itself — and it must, because the quotes are checked against the text that
  // was actually sent. Checking them against the file instead would call a perfectly good quote a
  // fabrication the moment a brief is long enough to be cut.
  const { text: brief, cut } = cutBrief(readFileSync(file, 'utf8'))
  if (brief.length < MIN_BRIEF_CHARS) {
    throw new Error(
      `${file}: ${brief.length} characters — the product refuses anything under ${MIN_BRIEF_CHARS}`,
    )
  }

  console.log(`take-home: ${company} — ${role}`)
  console.log(`  brief: ${file} (${brief.length} characters${cut ? ', cut' : ''})`)
  // The posting the route would have parsed, reduced to the two fields the research uses — the
  // same minimal ParsedJob smokeProcess builds, for the same reason.
  const parsed: ParsedJob = {
    company, role, roleFacts: [], gates: [], themes: [], scope: 'per-application', advisory: '',
  }
  let reads = { attempted: 0, landed: 0 }
  const guide = await researchTakeHome({
    company, role, parsed, brief,
    // Nothing has been added to the round, so the notice is the brief: 'notice' is the identity the
    // route would have handed over, and the one the 409 re-read would compare against.
    plannedFrom: 'notice',
    onGathers: reportGathers,
    onReads: (counts) => { reads = counts },
  })
  reportTakeHome(guide, brief, reads)
}

/**
 * The PDF road, on a file rather than through the route: read the bytes, base64 them as the
 * profile page's FileReader does, and print what the model read back. The character count is the
 * number the route's one length rule acts on; forty lines is enough to see whether the order
 * survived and the numbers came through. A transcription is the model's reading of the file, so
 * this is the run where that reading is checked against the document by eye.
 */
async function smokeAssignment(file: string): Promise<void> {
  const bytes = readFileSync(file)
  if (bytes.length > MAX_PDF_BYTES) {
    throw new Error(`${file}: ${bytes.length} bytes — the route answers 413 over ${MAX_PDF_BYTES}`)
  }
  console.log(`assignment: ${file} (${bytes.length} bytes)`)

  const { text } = await runAssignmentTranscribe({ pdfBase64: bytes.toString('base64') })
  const lines = text.split('\n')
  console.log(`\ntranscribed: ${text.length} characters, ${lines.length} lines`)
  console.log(`\nfirst ${Math.min(40, lines.length)} lines`)
  for (const line of lines.slice(0, 40)) console.log(`  ${line}`)
  if (lines.length > 40) console.log(`  … ${lines.length - 40} more lines`)
}

// ---- cover-letter: the positioning round, the letter, and the page it prints on ------------
// The same Marram posting the answerDraft mode uses, asked as a question of kind `cover-letter`
// rather than as a form field. There is no flow of its own to call: the letter's SYSTEM is
// chosen by `buildAnswerDraftPrompt` off the kind, and `runAnswerDraft` is what the route runs
// for a letter exactly as it does for an answer. The letterhead is filled in as somebody who
// knows who they are writing to would fill it in, the clarify round is run and every
// recommendation accepted, and what comes back is set on a real US-Letter page at the end.
// Tom's UK authorisation gate is unmet and explicit, so this is also the run where rule 8 has
// something real to be honest about.

// Written beside the transcript of the run that produced it, because that is the only way to
// read the two together: the letter is text in the transcript and a page here.
const LETTER_PDF = new URL(
  '../docs/superpowers/smoke/2026-09-07-cover-letter/letter.pdf',
  import.meta.url,
)

const since = (start: number) => ((Date.now() - start) / 1000).toFixed(1)

/**
 * A counted pass-through to the model, which is the only way to see from out here what a draft
 * actually cost. `runAnswerDraft` spends a second call when its guards reject the first letter,
 * and `generateStructured` spends one when the output misses the schema; neither is visible in
 * what comes back, and the difference between one call and two is most of the wait the pane has
 * to promise the person.
 *
 * It wraps `callClaude` rather than building a client of its own, so the run this reports as the
 * product's wait goes through the same instance production goes through.
 */
function countedGenerate(): { generate: StructuredCall; calls: () => number } {
  let calls = 0
  return {
    generate: (options) => {
      calls += 1
      return callClaude(options)
    },
    calls: () => calls,
  }
}

/**
 * The letter, and the four things a form answer is not measured by: its length against the target
 * and the ceiling, the guards `letterProblems` holds it to — that same ceiling, and the salutation
 * and close the letterhead asked for — that no contact detail reached the model, and what the
 * draft cost. `letterProblems` is empty on anything the
 * flow returns, so printing it says the check ran against the text that actually came back
 * rather than taking the flow's word for it.
 */
function reportLetter(out: AnswerDraftOut, letter: Letterhead, calls: number, seconds: string): void {
  reportDraft(out, TOM_LETTER, TOM_FACTS)

  const words = countUnits(out.text, 'words')
  const problems = letterProblems(out.text, letter)
  // Spec §4.1: email, phone and location are typeset by the layout and never enter a context
  // window, so no letter can carry one. The text is where it would show if one had.
  const leaked = [letter.email, letter.phone, letter.location].filter(
    (value) => value !== '' && out.text.includes(value),
  )

  console.log('\nletter checks')
  console.log(
    `  ${words} words (target ${LETTER_WORD_TARGET.min}–${LETTER_WORD_TARGET.max}, ceiling` +
      ` ${LETTER_WORD_CEILING}): ${words <= LETTER_WORD_CEILING ? 'ok' : 'OVER THE CEILING'}`,
  )
  // Named for what `letterProblems` actually returns rather than for the salutation and close
  // alone: it carries the ceiling too, so a letter that opened and closed perfectly and merely ran
  // long would fail here, and a line labelled for the greeting would be naming the wrong failure.
  console.log(
    `  the letter's own guards (ceiling, salutation, close): ${problems.length === 0 ? 'ok' : 'FAILED'}`,
  )
  for (const problem of problems) console.log(`      ${problem}`)
  console.log(
    `  no contact detail in the letter: ${leaked.length === 0 ? 'ok' : `IN THE TEXT: ${leaked.join(', ')}`}`,
  )
  console.log(`  model calls for the draft: ${calls} (one means nothing needed correcting)`)
  console.log(`  drafted in ${seconds}s`)
}

/**
 * `story` is the one input a letter cannot be judged without seeing both ways: with a telling the
 * lead block has something the facts do not say, and with none the prompt's own rule 1 asks for it
 * instead. The mode always passed one, so the second case could not be run at all; `no-story` runs
 * it. Everything else about the run is identical, and the header line records which case it was so
 * a saved transcript can still be told apart from the other.
 */
async function smokeCoverLetter(withStory: boolean): Promise<void> {
  console.log(
    `cover-letter: ${MARRAM.role} @ ${MARRAM.company}, to ${TOM_LETTERHEAD.recipient}` +
      ` x ${TOM_FACTS.length} facts` +
      `, ${withStory ? `a ${TOM_LETTER_STORY.length}-char telling` : 'no telling'}`,
  )

  const clarifyStarted = Date.now()
  const clarify = await runClarifyDraft({
    question: TOM_LETTER,
    jdText: MARRAM_JD,
    today: utcToday(),
    facts: TOM_FACTS,
    standardAnswers: TOM_STANDARD_ANSWERS,
    clarifyAnswers: [],
  })
  const clarifySeconds = since(clarifyStarted)
  const chosen = reportClarify(clarify)
  console.log(`\nasked in ${clarifySeconds}s`)

  console.log('\n\n=== the letter, with every recommendation accepted ===')
  console.log('chose: ' + chosen.map((c) => `${c.id}=${c.answer.join('/')}`).join(', '))
  const { generate, calls } = countedGenerate()
  const started = Date.now()
  const out = await runAnswerDraft(
    {
      question: TOM_LETTER,
      parsed: MARRAM,
      jdText: MARRAM_JD,
      today: utcToday(),
      facts: TOM_FACTS,
      standardAnswers: TOM_STANDARD_ANSWERS,
      voiceRules: TOM_VOICE_RULES,
      humanAnswers: [],
      clarifyAnswers: chosen,
      story: withStory ? TOM_LETTER_STORY : undefined,
      // The three fields the prompt is given, read off the letterhead exactly as the draft
      // route reads them off the record.
      letter: {
        name: TOM_LETTERHEAD.name,
        recipient: TOM_LETTERHEAD.recipient,
        recipientTitle: TOM_LETTERHEAD.recipientTitle,
      },
    },
    generate,
  )
  reportLetter(out, TOM_LETTERHEAD, calls(), since(started))

  const dateIso = todayIso()
  const bytes = await renderLetterPdf({
    letter: TOM_LETTERHEAD,
    company: MARRAM.company,
    text: out.text,
    dateIso,
  })
  writeFileSync(LETTER_PDF, bytes)
  console.log(`\npdf: ${bytes.length} bytes, dated ${dateIso} -> ${LETTER_PDF.pathname}`)
}

// ---- letterhead: the five fields the two documents can fill in ----------------------------
// The same Marram posting and the same eight facts the cover-letter mode uses, read for the
// letterhead rather than for the letter. There is nothing to accept or reject here: the flow
// returns a value only where a document states it, and the run is worth making because what it
// mostly returns is nulls — the posting names no recipient and no office, so the honest output is
// four blank lines and one location, and a mode that could not show that could not show the
// design at all.

/**
 * Which document a quote is actually in, worked out here rather than taken from the flow. The
 * flow drops a value and says nothing about why; the two corpora are what makes the difference
 * between "nobody wrote this" and "the right words, read out of the wrong document" — which is
 * rule 2's whole subject and the failure a reader of a transcript wants named.
 */
function quotedFrom(quote: string): string {
  const q = normalizeWs(quote)
  const found = [
    normalizeWs(TOM_FACTS.map((f) => `${f.claim}\n${f.sourceSnippet}`).join('\n')).includes(q)
      ? 'the facts'
      : '',
    normalizeWs(MARRAM_JD).includes(q) ? 'the posting' : '',
  ].filter(Boolean)
  return found.join(' and ') || 'NEITHER DOCUMENT'
}

/** What the model returned for one field, and what the flow did with it. */
function reportFill(
  field: string,
  returned: LetterheadFillOut[keyof LetterheadFillOut],
  kept: string | undefined,
): void {
  if (!returned) {
    console.log(`  ${field.padEnd(15)} not stated`)
    return
  }
  console.log(`  ${field.padEnd(15)} ${kept === undefined ? 'DROPPED' : 'filled'}: ${JSON.stringify(returned.text)}`)
  console.log(`      quote (${quotedFrom(returned.quote)}): ${JSON.stringify(returned.quote)}`)
  if (kept !== undefined && kept !== returned.text.trim()) {
    console.log(`      stored as: ${JSON.stringify(kept)}`)
  }
}

async function smokeLetterhead(): Promise<void> {
  console.log(
    `letterhead: ${MARRAM.role} @ ${MARRAM.company} x ${TOM_FACTS.length} facts,` +
      ` ${MARRAM_JD.length} characters of posting`,
  )

  // A pass-through that keeps the model's own answer. The flow returns only what survived its
  // guard, and a transcript that showed the survivors alone could not tell a field nobody stated
  // from a field stated in the wrong document — which is the one thing this run is for.
  let returned: LetterheadFillOut | null = null
  const generate: StructuredCall = async (options) => {
    const response = await callClaude(options)
    returned = response.output as LetterheadFillOut
    return response
  }

  const started = Date.now()
  const filled = await runLetterheadFill(
    { facts: TOM_FACTS, jdText: MARRAM_JD, parsed: { company: MARRAM.company, role: MARRAM.role } },
    generate,
  )
  const seconds = since(started)

  console.log('\nfields')
  const out: LetterheadFillOut | null = returned
  if (out === null) throw new Error('the model returned nothing at all')
  for (const field of ['phone', 'location', 'recipient', 'recipientTitle', 'companyAddress'] as const) {
    reportFill(field, out[field], filled[field])
  }

  const kept = Object.keys(filled)
  console.log(`\nfilled ${kept.length} of 5: ${kept.join(', ') || '(none)'}`)
  console.log(`read in ${seconds}s`)
}

/**
 * The third positional: which stage of the saved loop to practise, 1 when it is absent. A typo
 * throws rather than falling back — practising stage 1 and filing it as stage 11 is the one
 * mistake a run of this cannot recover from, because the output looks perfectly fine.
 */
function stageOrderArg(value: string | undefined): number {
  if (value === undefined) return 1
  const order = Number(value)
  if (!Number.isInteger(order) || order < 1) {
    throw new Error(`stageOrder must be a positive integer, not ${JSON.stringify(value)}`)
  }
  return order
}

async function main(): Promise<void> {
  // The second positional is a file for `profileIngest` and a mode for `formParse`; the
  // `process` mode reads it as the company, and takes the role from a third. `brief` and `mock`
  // read it as a saved `process` transcript, and the third as the stage of that loop to run.
  // `take-home` reads the first two as `process` does and takes the brief from a fourth;
  // `assignment` reads the second as a PDF, and `cover-letter` reads it as `no-story` or nothing.
  const [flow, file, role, brief] = process.argv.slice(2)
  if (flow === 'profileIngest' && file) return smokeProfileIngest(file)
  if (flow === 'jobInterpret') return smokeJobInterpret()
  if (flow === 'formParse' && (file === 'text' || file === 'image')) return smokeFormParse(file)
  if (flow === 'answerDraft') return smokeAnswerDraft()
  if (flow === 'clarifyDraft') return smokeClarifyDraft()
  if (flow === 'feedbackDistill') return smokeFeedbackDistill()
  if (flow === 'story') return smokeStory()
  if (flow === 'interview') return smokeInterview()
  if (flow === 'reconcile') return smokeReconcile()
  if (flow === 'process' && file && role) return smokeProcess(file, role)
  if (flow === 'brief' && file) return smokeBrief(file, stageOrderArg(role))
  if (flow === 'mock' && file) return smokeMock(file, stageOrderArg(role))
  if (flow === 'take-home' && file && role && brief) return smokeTakeHome(file, role, brief)
  if (flow === 'assignment' && file) return smokeAssignment(file)
  if (flow === 'letterhead') return smokeLetterhead()
  // Only the two forms the usage line names. `file !== 'no-story'` would read a typo —
  // `nostory`, `--no-story`, `story` — as "run with the telling", spend a real API call on the
  // case nobody asked for, and print a transcript that looks entirely correct; which of the two
  // cases ran is the whole of what the second prompt pass turned on.
  if (flow === 'cover-letter' && (file === undefined || file === 'no-story')) {
    return smokeCoverLetter(file === undefined)
  }

  console.error(
    'usage: tsx scripts/smoke-flows.ts profileIngest <file> | jobInterpret |' +
      ' formParse text|image | answerDraft | clarifyDraft | feedbackDistill | story |' +
      ' interview | reconcile | process "<company>" "<role>" |' +
      ' brief <transcript> [stageOrder] | mock <transcript> [stageOrder] |' +
      ' take-home "<company>" "<role>" <brief.txt> | assignment <file.pdf> |' +
      ' cover-letter [no-story] | letterhead',
  )
  process.exitCode = 1
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
