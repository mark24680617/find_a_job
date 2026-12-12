/**
 * The dry run's figure, which the owner approves before any paid run: every invocation the run
 * will make, sized from the request capture mode built (or an assumed size where it could not
 * reach), priced at its setting's model's rates. The expected figure is one call per invocation;
 * the ceiling assumes every retry. Pure: no I/O.
 */
import { settingKey, type ClaudeModel, type ClaudeSetting, type Effort, type ModelUsage } from '../../src/ai/claude'
import { GUARDED, type FlowName, type Invocation, type Results } from './metrics'
import type { EvalCase, RunOutput } from './runner'

const EFFORTS: readonly Effort[] = ['medium', 'high', 'xhigh']

/**
 * Dollars per million tokens, from the claude-api skill's model notes (shared/models.md and
 * shared/model-migration.md, read 2026-12-08): input, output, cache reads, and cache writes at the
 * five-minute rate. Thinking is billed as output, and Claude counts it inside `output`. No request
 * asks for caching, so the dry run prices input at the input rate alone; a run prices whatever
 * cache counts the API reports. No call is grounded (`processGather` is not run), so there is no
 * search price. A call the refusal fallback served is priced here at the requested model's rates,
 * so its cost is approximate: Opus's fallback, `claude-opus-4-8`, costs more.
 */
export const PRICES: Record<ClaudeModel, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
}

/**
 * How much dearer a refusal fallback's attempt can be than the requested model's, which the spend
 * stop counts it at (src/ai/claude.ts's `FALLBACK_MODEL`). `claude-opus-4-8` is $5 / $25 against
 * Opus 5.5's $4 / $20; `claude-sonnet-5` matches Sonnet 5.5's prices but for cache reads. Cache
 * reads are the one rate 1.25 does not bound (Opus 4.8's are 2.5 times Opus 5.5's), and no request
 * here asks for caching, so for this harness's traffic 1.25 bounds both fallbacks.
 */
export const FALLBACK_PRICE_FACTOR = 1.25

/** The models `PRICES` holds: the eval refuses to estimate a run that would send any other. */
export const PRICED_MODELS: ReadonlySet<string> = new Set(Object.keys(PRICES))

/** What one call's usage costs at `model`'s prices, in dollars: each of the four counts at its own rate. */
export function costUsd(model: ClaudeModel, u: ModelUsage): number {
  const p = PRICES[model]
  return (u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.cacheWrite) / 1e6
}

/**
 * Measured on Gemini. Claude's tokenizer has not been measured here, and the claude-api skill says
 * the current one counts the same text as about 30% more tokens than older Claude models, so input
 * may read low until a measured run's counts are compared. Input is a small share of the figure.
 */
export const CHARS_PER_TOKEN = 4

/**
 * A response schema is billed as input. A Gemini probe took a one-line prompt from 79 to 255 tokens
 * with a tiny schema, about 176; 250 is a round allowance above that, not yet measured on Claude.
 * The app's output schemas are larger, so on the big ones it can be a few hundred tokens short.
 */
export const SCHEMA_TOKENS = 250

/** Gemini measured an inline PNG at 1,132; 1,100 is the brief's round figure. The PDF figure is a guess for the ~24 KB brief. */
export const MEDIA_TOKENS = { image: 1_100, pdf: 2_000 }

export interface Assumptions {
  /** The answer alone, per call. */
  outputTokens: Record<FlowName, number>
  /** Thinking per call, billed as output, by effort. */
  thinkingTokens: Record<Effort, number>
  thinkingOverride: Partial<Record<FlowName, Partial<Record<Effort, number>>>>
  /** A measured run's output per call, answer and thinking together, by flow and setting key: replaces both guesses. */
  measuredOutput: Partial<Record<FlowName, Record<string, number>>>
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
  /** Guesses for Claude's thinking at each effort, none measured yet. */
  thinkingTokens: { medium: 3_000, high: 8_000, xhigh: 20_000 },
  /** After the letter's ~20k on 3.8 Flash (deps.md, "Thinking levels per flow — evaluated 2026-09-14"). */
  thinkingOverride: { coverLetter: { high: 20_000, xhigh: 40_000 } },
  measuredOutput: {},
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
 * A measured run's mean output replaces both guesses, the answer and the thinking, for each flow
 * and setting it measured; input sizes still come from the requests. A setting counts only when it
 * answered: some invocations and a finite output mean above 0. A setting whose every call threw
 * measured nothing, and keeps the guesses. The mean is per invocation, so a flow's retries and
 * correction rounds raise it — the figure errs high — and a call that throws records no tokens, so
 * it can also err low.
 */
export function assumptionsFrom(results: Results, base: Assumptions = DEFAULT_ASSUMPTIONS): Assumptions {
  const measured = { ...base.measuredOutput }
  for (const [flow, bySetting] of Object.entries(results.flows) as [FlowName, Results['flows'][string]][]) {
    const answered = Object.entries(bySetting).filter(
      ([, m]) => m.invocations > 0 && Number.isFinite(m.tokens.output) && m.tokens.output > 0,
    )
    if (answered.length === 0) continue
    measured[flow] = { ...measured[flow], ...Object.fromEntries(answered.map(([key, m]) => [key, m.tokens.output])) }
  }
  return { ...base, measuredOutput: measured }
}

export interface PlannedInvocation {
  caseId: string
  flow: FlowName
  /** `settingKey` of the setting the invocation sends, e.g. `claude-opus-5-5/high`. */
  setting: string
  promptChars: number | null
  media: { image: number; pdf: number }
  /** An own-setting plan whose flow no captured call reached: priced at `UNCAPTURED`. */
  assumedSetting: boolean
}

/** The setting an own-setting plan no captured call reached is priced at: the dearest allowed. */
const UNCAPTURED = 'claude-opus-5-5/xhigh'

/**
 * `captured` is a capture run at `'own'`, one run, so a captured invocation's setting is its flow's
 * own, read off its first call. A planned invocation takes the size, and for `'own'` the setting,
 * of the captured one at the same position within its case and flow (a flow's plan entries count
 * on from each other); failing a setting there, another captured call of the flow's; failing that,
 * `UNCAPTURED`. A step capture could not reach is sized later from `fallbackPromptTokens`, without
 * media. A case capture mode skipped is not planned: the paid run skips it too. A capture with more
 * invocations of a flow than the case's plan counts throws: a stale plan would understate. With
 * `swept`, as the run sends them, only those flows take each explicit setting, and every other flow
 * is planned at its own setting in each pass, since its case runs once per pass.
 */
export function plannedFrom(
  cases: EvalCase[],
  captured: RunOutput,
  settings: (ClaudeSetting | 'own')[],
  swept?: FlowName[],
): PlannedInvocation[] {
  const skipped = new Set(captured.skipped.map((s) => s.caseId))
  const ownSetting = new Map<FlowName, string>()
  for (const i of captured.invocations) {
    const setting = i.calls[0]?.setting
    if (setting !== undefined && !ownSetting.has(i.flow)) ownSetting.set(i.flow, setting)
  }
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
    for (const setting of settings) {
      const position = new Map<FlowName, number>()
      for (const { flow, count } of c.plan) {
        for (let k = 0; k < count; k++) {
          const n = position.get(flow) ?? 0
          position.set(flow, n + 1)
          const call = seen.get(flow)?.[n]?.calls[0]
          const own = call?.setting ?? ownSetting.get(flow)
          const sent = swept === undefined || swept.includes(flow) ? setting : 'own'
          planned.push({
            caseId: c.id,
            flow,
            setting: sent === 'own' ? (own ?? UNCAPTURED) : settingKey(sent),
            promptChars: call ? call.promptChars : null,
            media: call ? call.media : { image: 0, pdf: 0 },
            assumedSetting: sent === 'own' && own === undefined,
          })
        }
      }
    }
  }
  return planned
}

export interface EstimateRow {
  flow: FlowName
  setting: string
  invocations: number
  inputTokens: number
  /** Answer and thinking together, as Claude bills and counts them. */
  outputTokens: number
  expectedUsd: number
  ceilingUsd: number
  assumedInput: number
  assumedSetting: number
}

const count = (n: number) => Math.round(n).toLocaleString('en-US')
const dollars = (n: number) => `$${n.toFixed(2)}`

/**
 * Each row totals what the run sends for one flow × setting, `runs` times over. `skipped` is the
 * capture run's, required so the figure always says which cases it leaves out. A setting whose
 * model has no prices throws: the command refuses it first (`modelProblem`), and a figure without
 * it would understate.
 */
export function estimate(
  planned: PlannedInvocation[],
  runs: number,
  a: Assumptions,
  skipped: RunOutput['skipped'],
): { rows: EstimateRow[]; totalExpectedUsd: number; totalCeilingUsd: number; assumptions: string[] } {
  const byKey = new Map<string, EstimateRow>()
  for (const p of planned) {
    const key = `${p.flow} ${p.setting}`
    const row = byKey.get(key) ?? {
      flow: p.flow,
      setting: p.setting,
      invocations: 0,
      inputTokens: 0,
      outputTokens: 0,
      expectedUsd: 0,
      ceilingUsd: 0,
      assumedInput: 0,
      assumedSetting: 0,
    }
    byKey.set(key, row)
    const model = p.setting.slice(0, p.setting.indexOf('/'))
    const effort = p.setting.slice(p.setting.indexOf('/') + 1) as Effort
    if (!PRICED_MODELS.has(model)) throw new Error(`no prices for ${model} in scripts/eval/estimate.ts: add them to PRICES before estimating`)
    const prompt = p.promptChars === null ? a.fallbackPromptTokens[p.flow] : Math.ceil(p.promptChars / CHARS_PER_TOKEN)
    if (prompt === undefined) throw new Error(`no prompt size for ${p.flow}: capture mode did not reach it and fallbackPromptTokens has none`)
    const input = prompt + SCHEMA_TOKENS + p.media.image * MEDIA_TOKENS.image + p.media.pdf * MEDIA_TOKENS.pdf
    const output =
      a.measuredOutput[p.flow]?.[p.setting] ??
      a.outputTokens[p.flow] + (a.thinkingOverride[p.flow]?.[effort] ?? a.thinkingTokens[effort])
    const oneCall = costUsd(model as ClaudeModel, { input, output, cacheRead: 0, cacheWrite: 0 })
    row.invocations += runs
    row.inputTokens += input * runs
    row.outputTokens += output * runs
    row.expectedUsd += oneCall * runs
    row.ceilingUsd += oneCall * a.ceilingCalls[p.flow] * runs
    if (p.promptChars === null) row.assumedInput += runs
    if (p.assumedSetting) row.assumedSetting += runs
  }
  const rows = [...byKey.values()]
  const flowsWhere = (pick: (r: EstimateRow) => number) => [...new Set(rows.filter((r) => pick(r) > 0).map((r) => r.flow))]
  const flows = flowsWhere((r) => r.invocations)
  const sized = flowsWhere((r) => r.assumedInput)
  const unset = flowsWhere((r) => r.assumedSetting)
  const list = (fs: FlowName[], value: (flow: FlowName) => number) => fs.map((f) => `${f} ${count(value(f))}`).join(', ')
  const overrides = flows.flatMap((f) =>
    Object.entries(a.thinkingOverride[f] ?? {}).map(([effort, n]) => `${f} ${effort} ${count(n as number)}`),
  )
  const measured = rows.flatMap((r) => {
    const n = a.measuredOutput[r.flow]?.[r.setting]
    return n === undefined ? [] : [`${r.flow} ${r.setting} ${count(n)}`]
  })
  const prices = (Object.entries(PRICES) as [ClaudeModel, (typeof PRICES)[ClaudeModel]][]).map(
    ([model, p]) => `${model} ${dollars(p.input)} / ${dollars(p.output)} / ${dollars(p.cacheRead)} / ${dollars(p.cacheWrite)}`,
  )
  return {
    rows,
    totalExpectedUsd: rows.reduce((t, r) => t + r.expectedUsd, 0),
    totalCeilingUsd: rows.reduce((t, r) => t + r.ceilingUsd, 0),
    assumptions: [
      `price per million tokens, input / output / cache read / cache write: ${prices.join('; ')}; thinking billed as output; no request asks for caching, so input is priced at the input rate`,
      `input: each request's real size at ${CHARS_PER_TOKEN} characters a token (measured on Gemini, not Claude), plus ${count(SCHEMA_TOKENS)} for a response schema, ${count(MEDIA_TOKENS.image)} an image and ${count(MEDIA_TOKENS.pdf)} a PDF (a guess)`,
      `output and thinking tokens per call are guesses until a measured run replaces them; a measured mean is per invocation, so retries and correction rounds raise it, while a call that throws records none and lowers it`,
      `answer tokens per call: ${list(flows, (f) => a.outputTokens[f])}`,
      `thinking tokens per call, billed as output: ${EFFORTS.map((e) => `${e} ${count(a.thinkingTokens[e])}`).join(', ')}${overrides.length ? `; except ${overrides.join(', ')}` : ''}`,
      ...(measured.length ? [`measured output per call, answer and thinking together: ${measured.join(', ')}`] : []),
      `the ceiling assumes every retry, in calls per invocation: ${list(flows, (f) => a.ceilingCalls[f])}`,
      ...(sized.length
        ? [`prompt tokens where capture mode could not reach a step: ${list(sized, (f) => a.fallbackPromptTokens[f] as number)}`]
        : []),
      ...unset.map((f) => `own setting not captured for ${f}: priced at ${UNCAPTURED} until a measured run says otherwise`),
      ...skipped.map((s) => `case ${s.caseId} is not priced: capture mode skipped it (${s.reason})`),
    ],
  }
}

const usd = (n: number) => `$${n.toFixed(4)}`

/** A table per flow × setting, the two totals, then every assumption the figures rest on. */
export function formatEstimate(e: ReturnType<typeof estimate>): string {
  const head = ['flow', 'setting', 'invocations', 'input', 'output', 'assumed input', 'assumed setting', 'expected', 'ceiling']
  const body = e.rows.map((r) => [
    r.flow,
    r.setting,
    count(r.invocations),
    count(r.inputTokens),
    count(r.outputTokens),
    count(r.assumedInput),
    count(r.assumedSetting),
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
