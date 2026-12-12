/**
 * Output schemas for every flow. `generateStructured` (`src/ai/model.ts`) validates the model's
 * response against these before a flow ever sees it, so they are the boundary between "a model
 * said something" and "the app has data". Each mirrors a `src/lib/types.ts` interface — the
 * SchemaGuards block at the bottom fails the build if the two drift apart.
 *
 * `z` comes from 'genkit', not 'zod': Genkit re-exports its own zod instance and schemas
 * built with a second copy would not validate. See docs/notes/deps.md.
 */
import { z } from 'genkit'
import { STANDARD_KEYS } from '@/ai/prompts/profileIngest'
import type {
  AcceptedRewrite,
  ArtifactScope,
  Assignment,
  Changeset,
  Citation,
  ClarifyOption,
  ClarifyQuestion,
  DiagnoseResult,
  Fact,
  FactAdd,
  FactSkip,
  FactUpdate,
  MockDebrief,
  MockTurn,
  ParsedJob,
  PrepBrief,
  Profile,
  ProfileContact,
  QConstraints,
  Question,
  RoundType,
  TakeHomeGuide,
  VoiceRule,
} from '@/lib/types'

/** A question only the candidate can answer — never guessed, always asked. */
const AskHumanSchema = z.object({ question: z.string(), why: z.string() })

const ArtifactScopeSchema = z.enum(['per-application', 'per-profile', 'unknown'])

const RoundTypeSchema = z.enum([
  'recruiter-screen',
  'technical',
  'system-design',
  'behavioral',
  'panel',
  'onsite',
  'take-home',
  'other',
])

/**
 * Enforced, not merely documented: a model left to itself returns "fact-1", and the ids
 * have to match the `f<n>` sequence the profile merge allocates. Shared by facts and by
 * the citations that key into them — a citation naming a shape no fact can have is dead.
 * The message is the point: the retry shows it to the model, and "Invalid" teaches nothing.
 */
const factId = z.string().regex(/^f\d+$/, 'must be f<n>, e.g. f1')

const FactSchema = z.object({
  id: factId,
  claim: z.string(),
  sourceSnippet: z.string(),
  tags: z.array(z.string()),
})

const QConstraintsSchema = z.object({
  limit: z.number().optional(),
  unit: z.enum(['words', 'chars']).optional(),
  type: z.enum(['short-text', 'long-text', 'select', 'file']),
  required: z.boolean(),
})

const CitationSchema = z.object({ claimSpan: z.string(), factId })

/**
 * Enforced like `factId`: the flow that persists a clarify answer keys it back by this id,
 * and the prompt is told to number the questions `c1`..`cN`, so a model that returns
 * "question-1" would break the round-trip. The message is what the retry sees.
 */
const clarifyId = z.string().regex(/^c\d+$/, 'must be c<n>, e.g. c1')

const ClarifyOptionSchema = z.object({ label: z.string(), value: z.string() })

/**
 * A single positioning question. `question` and `why` are non-empty because a blank one is
 * a card the UI cannot render; `options` is 2-4 because one option is not a choice and more
 * than four is not a decision a person makes quickly. That `recommended` names one of the
 * option values is not a shape the schema can see — it is checked in the flow.
 */
const ClarifyQuestionSchema = z.object({
  id: clarifyId,
  question: z.string().min(1),
  why: z.string().min(1),
  options: z.array(ClarifyOptionSchema).min(2).max(4),
  recommended: z.string(),
  allowMultiple: z.boolean(),
  allowOther: z.boolean(),
})

const GateSchema = z.object({
  requirement: z.string(),
  met: z.enum(['yes', 'no', 'unclear']),
  posture: z.enum(['escape-clause', 'silent', 'explicit']),
  note: z.string(),
})

/** profileIngest: resume/notes in, cited facts out. Fact ids MUST be `f1`..`fN`. */
export const ProfileIngestOutSchema = z.object({
  facts: z.array(FactSchema),
  standardAnswers: z.record(z.string()),
  gaps: z.array(z.string()),
  // The four letterhead fields, `''` where the document does not state them. A required object
  // rather than an optional one: an omission is then a schema miss the retry sees and can fix,
  // where an optional field would come back missing and read as four blanks nobody asked for.
  contact: z.object({
    name: z.string(),
    email: z.string(),
    phone: z.string(),
    location: z.string(),
  }),
})

/**
 * What profileIngest asks the model for: the stored shape, with `standardAnswers` closed to the
 * eight keys the prompt lists, each one required. The stored record keeps its open `z.record` —
 * every profile written before this exists against it — but an open object cannot be sent: the
 * structured-output API wants every object closed. So the eight keys are now pinned by the schema
 * as well as the prompt, and an answer that drops one is a schema miss the retry sees.
 */
export const ProfileIngestWireSchema = ProfileIngestOutSchema.extend({
  standardAnswers: z.object(
    Object.fromEntries(STANDARD_KEYS.map((key) => [key, z.string()])) as Record<
      (typeof STANDARD_KEYS)[number],
      z.ZodString
    >,
  ),
})

/** jobInterpret: a job description in, the parsed posting out. */
export const JobInterpretOutSchema = z.object({
  company: z.string(),
  role: z.string(),
  roleFacts: z.array(z.string()),
  gates: z.array(GateSchema),
  themes: z.array(z.string()),
  scope: ArtifactScopeSchema,
  advisory: z.string(),
})

/** formParse: an application form in, its questions and artifact scope out. */
export const FormParseOutSchema = z.object({
  questions: z.array(z.object({ q: z.string(), constraints: QConstraintsSchema })),
  scope: ArtifactScopeSchema,
  scopeEvidence: z.string(),
})

/**
 * What formParse asks the model for: the stored shape, but with `limit` and `unit` required and
 * `.nullable()`, never `.optional()`. Optional, they were the only keys in the schema Claude could
 * leave out, and it did: in the owner's run of 2026-12-10 "Max 500 characters" was missing from 6
 * reads of 6, second looks told the limit word for word included (docs/notes/deps.md, "formParse's
 * limits (2026-12-10)"). The flow turns `null` back into an absent key before anything reads the
 * answer, so the record, and every consumer, keeps the shape it had.
 */
export const FormParseWireSchema = FormParseOutSchema.extend({
  questions: z.array(
    FormParseOutSchema.shape.questions.element.extend({
      constraints: QConstraintsSchema.extend({
        limit: z.number().nullable(),
        unit: z.enum(['words', 'chars']).nullable(),
      }),
    }),
  ),
})

/** answerDraft: one question in, a cited draft out (plus what it could not answer). */
export const AnswerDraftOutSchema = z.object({
  text: z.string(),
  citations: z.array(CitationSchema),
  askHuman: z.array(AskHumanSchema),
})

/**
 * clarifyDraft: one question plus the posting and facts in, at most four positioning
 * questions out — or none, when the facts already settle the answer.
 */
export const ClarifyDraftOutSchema = z.object({
  questions: z.array(ClarifyQuestionSchema).max(4),
})

/**
 * reconcileFacts: the fact bank plus a fresh extraction in, the smallest honest changeset out.
 *
 * An `add` is a fact minus its id — the id is the bank's to allocate, and a model that named one
 * would be naming a row it cannot see. `updates` and `skips` DO carry ids, because they point at
 * facts that already exist; that the id points at a real one is not a shape, so the route checks
 * it against the live bank rather than the schema pretending to.
 *
 * A skip's id is optional: an extracted claim can be already-covered by the profile as a whole
 * without duplicating one particular row, and a model forced to name a row would invent one.
 * The reason never is — a skip without a reason is exactly the silent drop this step exists to
 * prevent.
 */
export const ReconcileOutSchema = z.object({
  adds: z.array(
    z.object({
      claim: z.string().min(1),
      sourceSnippet: z.string(),
      tags: z.array(z.string()),
    }),
  ),
  updates: z.array(
    z.object({ id: factId, claim: z.string().min(1), tags: z.array(z.string()) }),
  ),
  skips: z.array(z.object({ id: factId.optional(), reason: z.string().min(1) })),
  questions: z.array(ClarifyQuestionSchema).max(4),
})

/** feedbackDistill: an edit in, at most three durable voice rules out. */
export const FeedbackDistillOutSchema = z.object({
  rules: z.array(z.object({ rule: z.string(), evidence: z.string() })).max(3),
})

/** interviewInterpret: an interview notice in, the round's facts out. */
export const InterviewInterpretOutSchema = z.object({
  roundType: RoundTypeSchema,
  // Nullable, not optional: an unknown date must be stated, not silently omitted.
  datetime: z.string().nullable(),
  people: z.array(z.string()),
  askHuman: z.array(AskHumanSchema),
})

/** prepBrief: role + profile in, the interview prep brief out. */
export const PrepBriefOutSchema = z.object({
  likelyTopics: z.array(z.string()),
  // sourceId is nullable rather than optional, for the same reason `datetime` is one schema
  // up: a question the model wrote itself has to SAY it has no source, or an omission and an
  // honest "nobody reported this" look alike and there is nothing left to check. The stored
  // brief keeps the field optional, so the route strips the null to absent before it writes.
  questionsToPrepare: z.array(
    z.object({ q: z.string(), angle: z.string(), sourceId: z.string().nullable() }),
  ),
  questionsToAsk: z.array(z.string()),
  factsToRehearse: z.array(z.string()),
  redFlags: z.array(z.string()),
})

/**
 * mockTurn: the interviewer's next line. `sourceId` is nullable rather than optional for the
 * reason `datetime` is: a turn that asks nobody's reported question has to say so, and absence
 * would be indistinguishable from the model forgetting the field. `closing` is not in the enum
 * — the closing line is written in code when the sixth answer lands, so the model is never in
 * a position to end the mock early or to end it in its own words.
 */
export const MockTurnOutSchema = z.object({
  say: z.string().min(1),
  sourceId: z.string().nullable(),
  kind: z.enum(['question', 'follow-up']),
})

/**
 * mockDebrief: what landed, where the answer stayed general, and every sentence the candidate
 * said about themselves that their facts do not support. `factsChecked` is missing on purpose:
 * how many facts the bank held is the route's to count, not the model's to claim — and the
 * screen reads it to decide whether the amber means anything at all.
 */
export const MockDebriefOutSchema = z.object({
  overall: z.string(),
  answers: z.array(
    z.object({
      question: z.string(),
      landed: z.array(z.string()),
      vague: z.array(z.string()),
      unsupported: z.array(z.object({ said: z.string(), why: z.string() })),
    }),
  ),
  code: z.object({ strengths: z.array(z.string()), gaps: z.array(z.string()) }).nullable(),
  rehearse: z.array(z.string()),
})

/**
 * assignmentTranscribe: a PDF in, its text out. One field, because that is the whole job — the
 * model is reading a document out, not judging it, and a second field would be a judgment.
 * Nothing bounds the length: whether a transcription is long enough to plan from is the
 * assignment route's one rule, applied to a paste, a link and a PDF alike, and a floor here
 * would be that same rule said differently for one of the three.
 */
export const AssignmentTranscribeOutSchema = z.object({ text: z.string() })

/**
 * resumeFindings: the failing checks explained, and nothing else.
 *
 * No `z.number()` anywhere: D1 puts every number on this feature in code, over judgements the
 * product can show the user. The `checkId` regex is the same shape `checkSources.ts` keys on, and
 * the flow's guard is what makes it one of the failures actually handed over — the regex only says
 * it looks like an id. `askHuman` is `.nullable()`, never `.optional()`: `z.string().nullable()`
 * survives the round trip and an absent key does not (docs/notes/deps.md:124).
 */
export const ResumeFindingsOutSchema = z.object({
  findings: z.array(
    z.object({
      checkId: z.string().regex(/^[a-z][a-z0-9-]+$/, 'a check id, like contact-in-header'),
      quote: z.string().min(1),
      explanation: z.string().min(1),
      fix: z.string().min(1),
      askHuman: z.object({ question: z.string().min(1), why: z.string().min(1) }).nullable(),
    }),
  ),
})

export type ProfileIngestOut = z.infer<typeof ProfileIngestOutSchema>
export type JobInterpretOut = z.infer<typeof JobInterpretOutSchema>
export type FormParseOut = z.infer<typeof FormParseOutSchema>
export type FormParseWire = z.infer<typeof FormParseWireSchema>
export type AnswerDraftOut = z.infer<typeof AnswerDraftOutSchema>
export type ClarifyDraftOut = z.infer<typeof ClarifyDraftOutSchema>
export type ReconcileOut = z.infer<typeof ReconcileOutSchema>
export type FeedbackDistillOut = z.infer<typeof FeedbackDistillOutSchema>
export type InterviewInterpretOut = z.infer<typeof InterviewInterpretOutSchema>
export type PrepBriefOut = z.infer<typeof PrepBriefOutSchema>
export type MockTurnOut = z.infer<typeof MockTurnOutSchema>
export type MockDebriefOut = z.infer<typeof MockDebriefOutSchema>
export type AssignmentTranscribeOut = z.infer<typeof AssignmentTranscribeOutSchema>
export type ResumeFindingsOut = z.infer<typeof ResumeFindingsOutSchema>

/** `true` only when the two types are assignable in both directions. */
type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
/** Anything but `true` here is a compile error, which is the whole point. */
type Assert<T extends true> = T

/**
 * Compile-time only — no runtime cost. Exported so it is never "unused"; nothing should
 * import it. A flow output is often a slice of a stored type (the db stamps `createdAt`,
 * the UI adds `status`), so each check names the exact slice it must match.
 */
export type SchemaGuards = [
  // The contact is split out of the whole-shape check on both sides: the stored one is optional,
  // because every profile written before it exists without one, and the extracted one is not.
  Assert<Mutual<Omit<ProfileIngestOut, 'contact'>, Omit<Profile, 'voiceRules' | 'contact'>>>,
  Assert<Mutual<ProfileIngestOut['contact'], ProfileContact>>,
  Assert<Mutual<ProfileIngestOut['facts'][number], Fact>>,
  Assert<Mutual<JobInterpretOut, ParsedJob>>,
  Assert<Mutual<FormParseOut['questions'][number], Pick<Question, 'q' | 'constraints'>>>,
  Assert<Mutual<FormParseOut['questions'][number]['constraints'], QConstraints>>,
  // The form's read is the record's schema extended in two places, and these name them: `limit`
  // and `unit` are nullable on the wire, where Claude must state them, and optional on the record.
  Assert<Mutual<FormParseWire['questions'][number]['constraints']['limit'], NonNullable<QConstraints['limit']> | null>>,
  Assert<Mutual<FormParseWire['questions'][number]['constraints']['unit'], NonNullable<QConstraints['unit']> | null>>,
  Assert<Mutual<FormParseOut['scope'], ArtifactScope>>,
  Assert<Mutual<Pick<AnswerDraftOut, 'text' | 'citations'>, NonNullable<Question['draft']>>>,
  Assert<Mutual<AnswerDraftOut['citations'][number], Citation>>,
  Assert<Mutual<AnswerDraftOut['askHuman'][number], Question['askHuman'][number]>>,
  Assert<Mutual<ClarifyDraftOut['questions'][number], ClarifyQuestion>>,
  Assert<Mutual<ClarifyDraftOut['questions'][number]['options'][number], ClarifyOption>>,
  Assert<Mutual<Omit<ReconcileOut, 'questions'>, Changeset>>,
  Assert<Mutual<ReconcileOut['adds'][number], FactAdd>>,
  Assert<Mutual<ReconcileOut['updates'][number], FactUpdate>>,
  Assert<Mutual<ReconcileOut['skips'][number], FactSkip>>,
  Assert<Mutual<ReconcileOut['questions'][number], ClarifyQuestion>>,
  Assert<Mutual<FeedbackDistillOut['rules'][number], Omit<VoiceRule, 'createdAt'>>>,
  Assert<Mutual<InterviewInterpretOut['roundType'], RoundType>>,
  Assert<Mutual<InterviewInterpretOut['askHuman'][number], Question['askHuman'][number]>>,
  // PrepBriefOut and PrepBrief have stopped being one shape, so the guard splits rather than
  // being dropped: `basis` is the route's to write and never the model's, and the output's
  // sourceId is nullable where the stored one is optional. Everything else stays pinned in
  // both directions — only the one field that genuinely differs is relaxed, and it is named.
  Assert<Mutual<Omit<PrepBriefOut, 'questionsToPrepare'>, Omit<PrepBrief, 'questionsToPrepare' | 'basis'>>>,
  Assert<
    Mutual<
      PrepBriefOut['questionsToPrepare'][number],
      Omit<PrepBrief['questionsToPrepare'][number], 'sourceId'> & { sourceId: string | null }
    >
  >,
  Assert<Mutual<MockTurnOut['kind'], Exclude<NonNullable<MockTurn['kind']>, 'closing'>>>,
  Assert<Mutual<Omit<MockDebriefOut, 'code'>, Omit<MockDebrief, 'code' | 'factsChecked'>>>,
  Assert<Mutual<NonNullable<MockDebriefOut['code']>, NonNullable<MockDebrief['code']>>>,
  // The transcription is the `text` of a stored Assignment and nothing else. `source`, `url`,
  // `addedAt` and `cut` are the route's to write, because they are facts about how the brief
  // arrived rather than anything the model read in it.
  Assert<Mutual<AssignmentTranscribeOut, Pick<Assignment, 'text'>>>,
  // The guide's output and its record differ in exactly two places, and both are named here
  // rather than waved through: `timeLimit` and a step's `budget` are nullable on the wire
  // because Gemini's structured output, which they were written for, returned `null` and not
  // absence, and optional on the record because a stored `null` would put an empty quotation on
  // screen. Everything else stays pinned in both directions, so a field added to the guide and
  // forgotten in the schema is a build failure. `plan` and `brief` are split out only to say
  // those two things.
  Assert<Mutual<Omit<TakeHomeSynthesizeOut, 'plan' | 'brief'>, Pick<TakeHomeGuide, 'reported' | 'askRecruiter' | 'caveats'>>>,
  Assert<Mutual<Omit<TakeHomeSynthesizeOut['brief'], 'timeLimit'>, Omit<TakeHomeGuide['brief'], 'timeLimit'>>>,
  Assert<Mutual<TakeHomeSynthesizeOut['brief']['timeLimit'], NonNullable<TakeHomeGuide['brief']['timeLimit']> | null>>,
  Assert<Mutual<TakeHomeSynthesizeOut['plan'][number], Omit<TakeHomeGuide['plan'][number], 'budget'> & { budget: string | null }>>,
  // The findings are stored on DiagnoseResult exactly as the flow returned them: reviewedFrom,
  // judge and ranAt are the route's, and nothing inside a finding is.
  Assert<Mutual<ResumeFindingsOut['findings'], DiagnoseResult['findings']>>,
  Assert<Mutual<BulletRewriteOut['rewrites'][number]['citations'], AcceptedRewrite['citations']>>,
]

/**
 * processDigest: one write-up in, what a candidate should take from it out. Quotes are
 * verified in code afterwards; the schema only bounds the counts. `stages` is required and a
 * stage's `duration` and `covers` are `.nullable()`, never `.optional()`: Claude leaves out a key
 * it may omit (`FormParseWireSchema`), and a length left out here is one the map, which sees only
 * the digest, tells the candidate no write-up gives. The stages go to the synthesis alone; the
 * stored `CommunityGuide` keeps the fields it had.
 */
export const ProcessDigestOutSchema = z.object({
  takeaways: z.array(z.string()).max(5),
  stages: z
    .array(z.object({ name: z.string().min(1), duration: z.string().nullable(), covers: z.string().nullable() }))
    .max(8),
  questionsReported: z.array(z.string()).max(12),
  quotes: z.array(z.string()).max(3),
  publishedAt: z.string().nullable(),
  firstHand: z.boolean(),
})
export type ProcessDigestOut = z.infer<typeof ProcessDigestOutSchema>

const stageKind = z.enum(['recruiter-screen', 'technical', 'system-design', 'behavioral', 'panel', 'onsite', 'take-home', 'other'])
const stageFormat = z.enum(['call', 'video', 'onsite', 'async', 'unknown'])
const confidence = z.enum(['posting', 'community', 'inferred'])

/**
 * processSynthesize: the loop, from the evidence. Nullable rather than optional for the
 * fields the model may leave out — Gemini's structured output, which it was written for, handled
 * `null` and not absence. The guard in `src/lib/research/guard.ts` enforces what the schema
 * cannot say.
 */
export const ProcessSynthesizeOutSchema = z.object({
  stages: z.array(
    z.object({
      order: z.number().int(),
      name: z.string().min(1),
      kind: stageKind,
      format: stageFormat,
      duration: z.string().nullable(),
      whatItProbes: z.string(),
      tips: z.array(z.string()),
      sourceIds: z.array(z.string()),
      confidence,
    }),
  ),
  takeHome: z.object({
    present: z.enum(['yes', 'no', 'unknown']),
    description: z.string(),
    timeBudget: z.string().nullable(),
    tips: z.array(z.string()),
    sourceIds: z.array(z.string()),
  }),
  timeline: z.string().nullable(),
  askRecruiter: z.array(z.string()),
  caveats: z.array(z.string()),
})
export type ProcessSynthesizeOut = z.infer<typeof ProcessSynthesizeOutSchema>

/**
 * takeHomeDigest: one write-up about a company's take-home in, what it says out. More
 * structured than `ProcessDigestOutSchema` because the synthesis builds the reported half of a
 * guide field by field from these. Like it, no mutual guard: the stored `TakeHomeDigest` keeps
 * a strict subset of these fields plus two the run writes itself (`sourceId` and `stale`), and
 * the schema only bounds the counts — the quotes are verified against the text in the flow.
 */
export const TakeHomeDigestOutSchema = z.object({
  task: z.string(),
  timeGiven: z.string(),
  deliverables: z.array(z.string()),
  evaluation: z.array(z.string()),
  pitfalls: z.array(z.string()),
  takeaways: z.array(z.string()).max(5),
  quotes: z.array(z.string()).max(3),
  publishedAt: z.string().nullable(),
  firstHand: z.boolean(),
})
export type TakeHomeDigestOut = z.infer<typeof TakeHomeDigestOutSchema>

/**
 * The two shapes that keep a guide's sentences apart, and the reason this feature can be
 * checked at all: a `Quoted` carries a verbatim span of the brief, a `Cited` carries the source
 * ids that say it. Neither is exported — nothing outside this file builds one, and the stored
 * `Quoted`/`Cited` in `src/lib/types.ts` are what the rest of the product reads.
 */
const QuotedSchema = z.object({ text: z.string(), quote: z.string() })
const CitedSchema = z.object({ text: z.string(), sourceIds: z.array(z.string()) })

/**
 * takeHomeSynthesize: the brief and the evidence in, the guide out. Nullable rather than
 * optional for the two fields the model may leave out, for the reason `ProcessSynthesizeOut`
 * gives. The plan is uncapped here on purpose: twelve is a judgment about how long a plan may
 * be, not a shape, and `guardTakeHomeGuide` is where it is made — as a rejection the model gets
 * told about, rather than a validation error it only sees as "Invalid".
 */
export const TakeHomeSynthesizeOutSchema = z.object({
  brief: z.object({
    task: z.string(),
    timeLimit: QuotedSchema.nullable(),
    deliverables: z.array(QuotedSchema),
    constraints: z.array(QuotedSchema),
    evaluation: z.array(QuotedSchema),
  }),
  reported: z.object({
    tasks: z.array(CitedSchema),
    evaluation: z.array(CitedSchema),
    pitfalls: z.array(CitedSchema),
    time: z.array(CitedSchema),
  }),
  plan: z.array(z.object({ step: z.string(), budget: z.string().nullable() })),
  askRecruiter: z.array(z.string()),
  caveats: z.array(z.string()),
})
export type TakeHomeSynthesizeOut = z.infer<typeof TakeHomeSynthesizeOutSchema>

/**
 * letterheadFill: the candidate's facts and the posting in, the five letterhead fields the two
 * documents can supply out. Nullable rather than optional on every one, for the reason
 * `ProcessSynthesizeOut` gives and one of this flow's own: an unknown here is the answer, not an
 * omission, and a field the model simply forgot to write would otherwise be indistinguishable
 * from one it looked for and did not find.
 *
 * `text` and `quote` are both non-empty, because a value with neither is nothing and a value with
 * no quote is a guess. Whether the quote is really in the document it claims is not a shape and
 * cannot be checked here — `runLetterheadFill` checks it against the corpus the field was named
 * for, and drops the value when it is not there.
 */
const FillSchema = z.object({ text: z.string().min(1), quote: z.string().min(1) }).nullable()

export const LetterheadFillOutSchema = z.object({
  phone: FillSchema,
  location: FillSchema,
  recipient: FillSchema,
  recipientTitle: FillSchema,
  companyAddress: FillSchema,
})
export type LetterheadFillOut = z.infer<typeof LetterheadFillOutSchema>

/**
 * bulletRewrite: the failing bullets in, a PROPOSAL out. Nothing here is stored until the
 * candidate accepts it, which is `reconcileFacts`' disposition and for the same reason — this
 * is the candidate's document and the model does not get to edit it.
 *
 * `factId` and `resumeSpan` are both nullable and never both absent: a citation names a fact, a
 * span of the stored resume, or both, and the flow refuses one that names neither. `shape` is
 * the honest set of answers to a missing Y — a range, a frequency or a scale — and it is an
 * enum rather than free text because the page renders a field per shape. `skipped` carries its
 * reason, as `FactSkip` does, so every bullet handed over is accounted for on screen rather
 * than quietly dropped.
 */
export const BulletRewriteOutSchema = z.object({
  rewrites: z.array(z.object({
    bulletId: z.string().regex(/^b\d+$/, 'a bullet id from the resume, like b7'),
    text: z.string().min(1),
    citations: z.array(z.object({
      claimSpan: z.string().min(1),      // verbatim substring of `text`
      factId: z.string().nullable(),     // a fact in the bank
      resumeSpan: z.string().nullable(), // verbatim substring of the stored resume text
    })),
    askHuman: z.array(z.object({
      question: z.string().min(1), why: z.string().min(1),
      shape: z.enum(['range', 'frequency', 'scale']).nullable(),   // the honest shapes for a missing Y
    })),
    skipped: z.object({ reason: z.string().min(1) }).nullable(),   // skips carry a reason, as reconcileFacts does
  })),
})
export type BulletRewriteOut = z.infer<typeof BulletRewriteOutSchema>
