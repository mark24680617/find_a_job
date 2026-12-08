/**
 * The dry run's figure, which the owner approves before any paid run: every invocation the run
 * will make, sized from the request capture mode built (or an assumed size where it could not
 * reach), priced at Hydrogen's rate. The expected figure is one call per invocation; the ceiling
 * assumes every retry. Pure: no I/O.
 */
import { GUARDED, type FlowName, type Invocation, type Results } from './metrics'
import type { EvalCase, RunOutput } from './runner'

const LEVELS = ['LOW', 'MEDIUM', 'HIGH'] as const
type Level = (typeof LEVELS)[number]
const isLevel = (level: string): level is Level => (LEVELS as readonly string[]).includes(level)

/**
 * Dollars per million tokens for `gemini-4-hydrogen`, thinking billed as output, flat, with no
 * change in 2027 (deps.md, "Moved to `gemini-4-hydrogen` — VERIFIED 2026-11-19"). No call is
 * grounded (`processGather` is not run), so there is no search price.
 */
export const PRICE_PER_M = { input: 1.5, output: 7.5 }

/** The model `PRICE_PER_M` is for: the eval refuses to estimate a run on any other. */
export const PRICED_MODEL = 'gemini-4-hydrogen'

/** What one call's tokens cost, in dollars: input at the input price, output and thought at the output price. */
export function costUsd(tokens: { input: number; output: number; thought: number }): number {
  return (tokens.input * PRICE_PER_M.input + (tokens.output + tokens.thought) * PRICE_PER_M.output) / 1e6
}

export const CHARS_PER_TOKEN = 4

/**
 * A response schema is billed as input. In the same section's Hydrogen probe a tiny schema took a
 * one-line prompt from 79 to 255 tokens, about 176; 250 is a round allowance above that. The app's
 * output schemas are larger, so on the big ones it can be a few hundred tokens short, but input is
 * a small share of the figure.
 */
export const SCHEMA_TOKENS = 250

/** The same probe measured an inline PNG at 1,132; 1,100 is the brief's round figure. The PDF figure is a guess for the ~24 KB brief. */
export const MEDIA_TOKENS = { image: 1_100, pdf: 2_000 }

export interface Assumptions {
  outputTokens: Record<FlowName, number>
  thoughtTokens: Record<Level, number>
  thoughtOverride: Partial<Record<FlowName, Partial<Record<Level, number>>>>
  fallbackPromptTokens: Partial<Record<FlowName, number>>
  ceilingCalls: Record<FlowName, number>
}

const outputTokens: Record<FlowName, number> = {
  profileIngest: 2_000,
  reconcileFacts: 1_200,
  jobInterpret: 800,
  formParse: 600,
  clarifyDraft: 600,
  answerDraft: 400,
  coverLetter: 900,
  letterheadFill: 200,
  feedbackDistill: 200,
  interviewInterpret: 200,
  prepBrief: 900,
  mockTurn: 120,
  mockDebrief: 900,
  processDigest: 400,
  processSynthesize: 1_500,
  takeHomeDigest: 400,
  takeHomeSynthesize: 1_500,
  assignmentTranscribe: 1_500,
  judgeFallback: 30,
  resumeFindings: 900,
  bulletRewrite: 600,
}

/** Guesses, every one, until a measured run's results replace them (`assumptionsFrom`). */
export const DEFAULT_ASSUMPTIONS: Assumptions = {
  outputTokens,
  thoughtTokens: { LOW: 500, MEDIUM: 4_000, HIGH: 12_000 },
  /** After the letter's ~20k on 3.8 Flash (deps.md, "Thinking levels per flow — evaluated 2026-09-14"). */
  thoughtOverride: { coverLetter: { MEDIUM: 20_000, HIGH: 40_000 } },
  /** For steps capture mode cannot reach because they need an earlier answer. */
  fallbackPromptTokens: {
    reconcileFacts: 3_000,
    mockTurn: 3_000,
    mockDebrief: 4_000,
    processSynthesize: 4_000,
    takeHomeSynthesize: 5_000,
    takeHomeDigest: 1_500,
  },
  ceilingCalls: Object.fromEntries(
    (Object.keys(outputTokens) as FlowName[]).map((flow) => [flow, GUARDED.has(flow) ? 4 : 2]),
  ) as Record<FlowName, number>,
}

/**
 * A measured run's means replace the assumed output (weighted by invocations across the flow's
 * levels) and thought tokens (per level); input sizes still come from the requests. A level counts
 * only when it answered: some invocations and a finite output mean above 0 (thought may be 0 then).
 * A level whose every call threw measured nothing, and keeps the assumption.
 * A measured mean is a lower bound: a call that throws records zero tokens.
 */
export function assumptionsFrom(results: Results, base: Assumptions = DEFAULT_ASSUMPTIONS): Assumptions {
  const output = { ...base.outputTokens }
  const override = { ...base.thoughtOverride }
  for (const [flow, byLevel] of Object.entries(results.flows) as [FlowName, Results['flows'][string]][]) {
    let invocations = 0
    let tokens = 0
    const thought = { ...override[flow] }
    for (const [level, m] of Object.entries(byLevel)) {
      const answered =
        m.invocations > 0 && Number.isFinite(m.tokens.output) && m.tokens.output > 0 && Number.isFinite(m.tokens.thought)
      if (!isLevel(level) || !answered) continue
      invocations += m.invocations
      tokens += m.tokens.output * m.invocations
      thought[level] = m.tokens.thought
    }
    if (invocations === 0) continue
    output[flow] = tokens / invocations
    override[flow] = thought
  }
  return { ...base, outputTokens: output, thoughtOverride: override }
}

export interface PlannedInvocation {
  caseId: string
  flow: FlowName
  level: Level
  promptChars: number | null
  media: { image: number; pdf: number }
  structured: boolean
  /** An own-level plan whose flow no captured call reached: priced at HIGH. */
  assumedLevel: boolean
}

/**
 * `captured` is a capture run at `'own'`, one run, so a captured invocation's level is its flow's
 * own, read off its first call. A planned invocation takes the size, and for `'own'` the level, of
 * the captured one at the same position within its case and flow (a flow's plan entries count on
 * from each other); failing a level there, another captured call of the flow's; failing that, HIGH.
 * A step capture could not reach is sized later from `fallbackPromptTokens`, assumed structured and
 * without media. A case capture mode skipped is not planned: the paid run skips it too. A capture
 * with more invocations of a flow than the case's plan counts throws: a stale plan would understate.
 * With `swept`, as the run sends them, only those flows take each explicit level, and every other
 * flow is planned at its own level in each pass, since its case runs once per pass.
 */
export function plannedFrom(
  cases: EvalCase[],
  captured: RunOutput,
  levels: (Level | 'own')[],
  swept?: FlowName[],
): PlannedInvocation[] {
  const skipped = new Set(captured.skipped.map((s) => s.caseId))
  const ownLevel = new Map<FlowName, Level>()
  for (const i of captured.invocations) if (isLevel(i.level) && !ownLevel.has(i.flow)) ownLevel.set(i.flow, i.level)
  const planned: PlannedInvocation[] = []
  for (const c of cases) {
    if (skipped.has(c.id)) continue
    const seen = new Map<FlowName, Invocation[]>()
    for (const i of captured.invocations) if (i.caseId === c.id) seen.set(i.flow, [...(seen.get(i.flow) ?? []), i])
    for (const [flow, made] of seen) {
      const counted = c.plan.reduce((t, p) => t + (p.flow === flow ? p.count : 0), 0)
      if (made.length > counted) {
        throw new Error(`case ${c.id}: capture made ${made.length} ${flow} invocations but its plan counts ${counted}`)
      }
    }
    for (const level of levels) {
      const position = new Map<FlowName, number>()
      for (const { flow, count } of c.plan) {
        for (let k = 0; k < count; k++) {
          const n = position.get(flow) ?? 0
          position.set(flow, n + 1)
          const match = seen.get(flow)?.[n]
          const call = match?.calls[0]
          const own = match && isLevel(match.level) ? match.level : ownLevel.get(flow)
          const sent = swept === undefined || swept.includes(flow) ? level : 'own'
          planned.push({
            caseId: c.id,
            flow,
            level: sent === 'own' ? (own ?? 'HIGH') : sent,
            promptChars: call ? call.promptChars : null,
            media: call ? call.media : { image: 0, pdf: 0 },
            structured: call ? call.structured : true,
            assumedLevel: sent === 'own' && own === undefined,
          })
        }
      }
    }
  }
  return planned
}

export interface EstimateRow {
  flow: FlowName
  level: string
  invocations: number
  inputTokens: number
  outputTokens: number
  thoughtTokens: number
  expectedUsd: number
  ceilingUsd: number
  assumedInput: number
  assumedLevel: number
}

const count = (n: number) => Math.round(n).toLocaleString('en-US')

/**
 * Each row totals what the run sends for one flow × level, `runs` times over. `skipped` is the
 * capture run's, required so the figure always says which cases it leaves out.
 */
export function estimate(
  planned: PlannedInvocation[],
  runs: number,
  a: Assumptions,
  skipped: RunOutput['skipped'],
): { rows: EstimateRow[]; totalExpectedUsd: number; totalCeilingUsd: number; assumptions: string[] } {
  const byKey = new Map<string, EstimateRow>()
  for (const p of planned) {
    const key = `${p.flow} ${p.level}`
    const row = byKey.get(key) ?? {
      flow: p.flow,
      level: p.level,
      invocations: 0,
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      expectedUsd: 0,
      ceilingUsd: 0,
      assumedInput: 0,
      assumedLevel: 0,
    }
    byKey.set(key, row)
    const prompt = p.promptChars === null ? a.fallbackPromptTokens[p.flow] : Math.ceil(p.promptChars / CHARS_PER_TOKEN)
    if (prompt === undefined) throw new Error(`no prompt size for ${p.flow}: capture mode did not reach it and fallbackPromptTokens has none`)
    const input =
      prompt + (p.structured ? SCHEMA_TOKENS : 0) + p.media.image * MEDIA_TOKENS.image + p.media.pdf * MEDIA_TOKENS.pdf
    const output = a.outputTokens[p.flow]
    const thought = a.thoughtOverride[p.flow]?.[p.level] ?? a.thoughtTokens[p.level]
    const oneCall = costUsd({ input, output, thought })
    row.invocations += runs
    row.inputTokens += input * runs
    row.outputTokens += output * runs
    row.thoughtTokens += thought * runs
    row.expectedUsd += oneCall * runs
    row.ceilingUsd += oneCall * a.ceilingCalls[p.flow] * runs
    if (p.promptChars === null) row.assumedInput += runs
    if (p.assumedLevel) row.assumedLevel += runs
  }
  const rows = [...byKey.values()]
  const flowsWhere = (pick: (r: EstimateRow) => number) => [...new Set(rows.filter((r) => pick(r) > 0).map((r) => r.flow))]
  const flows = flowsWhere((r) => r.invocations)
  const sized = flowsWhere((r) => r.assumedInput)
  const levelled = flowsWhere((r) => r.assumedLevel)
  const list = (fs: FlowName[], value: (flow: FlowName) => number) => fs.map((f) => `${f} ${count(value(f))}`).join(', ')
  const overrides = flows.flatMap((f) =>
    Object.entries(a.thoughtOverride[f] ?? {}).map(([level, n]) => `${f} ${level} ${count(n as number)}`),
  )
  return {
    rows,
    totalExpectedUsd: rows.reduce((t, r) => t + r.expectedUsd, 0),
    totalCeilingUsd: rows.reduce((t, r) => t + r.ceilingUsd, 0),
    assumptions: [
      `price: $${PRICE_PER_M.input.toFixed(2)} per million input tokens, $${PRICE_PER_M.output.toFixed(2)} per million output tokens, thinking billed as output (gemini-4-hydrogen, flat)`,
      `input: each request's real size at ${CHARS_PER_TOKEN} characters a token, plus ${count(SCHEMA_TOKENS)} for a response schema, ${count(MEDIA_TOKENS.image)} an image and ${count(MEDIA_TOKENS.pdf)} a PDF (a guess)`,
      `output and thought tokens per call are guesses until a measured run replaces them, and a measured mean is a lower bound (a call that throws records none)`,
      `output tokens per call: ${list(flows, (f) => a.outputTokens[f])}`,
      `thought tokens per call: ${LEVELS.map((l) => `${l} ${count(a.thoughtTokens[l])}`).join(', ')}${overrides.length ? `; except ${overrides.join(', ')}` : ''}`,
      `the ceiling assumes every retry, in calls per invocation: ${list(flows, (f) => a.ceilingCalls[f])}`,
      ...(sized.length
        ? [`prompt tokens where capture mode could not reach a step: ${list(sized, (f) => a.fallbackPromptTokens[f] as number)}`]
        : []),
      ...(levelled.length ? [`own level not captured for ${levelled.join(', ')}: priced at HIGH until a measured run says otherwise`] : []),
      ...skipped.map((s) => `case ${s.caseId} is not priced: capture mode skipped it (${s.reason})`),
    ],
  }
}

const usd = (n: number) => `$${n.toFixed(4)}`

/** A table per flow × level, the two totals, then every assumption the figures rest on. */
export function formatEstimate(e: ReturnType<typeof estimate>): string {
  const head = ['flow', 'level', 'invocations', 'input', 'output', 'thought', 'assumed input', 'assumed level', 'expected', 'ceiling']
  const body = e.rows.map((r) => [
    r.flow,
    r.level,
    count(r.invocations),
    count(r.inputTokens),
    count(r.outputTokens),
    count(r.thoughtTokens),
    count(r.assumedInput),
    count(r.assumedLevel),
    usd(r.expectedUsd),
    usd(r.ceilingUsd),
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((cells) => cells[i].length)))
  const line = (cells: string[]) => cells.map((c, i) => (i < 2 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ')
  return [
    line(head),
    ...body.map(line),
    '',
    `expected: ${usd(e.totalExpectedUsd)}`,
    `ceiling, every retry taken: ${usd(e.totalCeilingUsd)}`,
    '',
    'assumptions:',
    ...e.assumptions.map((s) => `- ${s}`),
  ].join('\n')
}
