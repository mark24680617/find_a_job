/**
 * The eval command's pure pieces: its arguments, the checks between a dry run's figure and a paid
 * run, and the checks on the files it reads. No I/O.
 */
import { z } from 'genkit'
import type { ClaudeModel, ClaudeSetting, Effort } from '../../src/ai/claude'
import { CASES } from './cases'
import { LABEL, RESULTS_MODEL, type FlowName } from './metrics'

export interface EvalArgs {
  mode: 'dry-run' | 'run' | 'write-baseline' | 'compare'
  cases: string[] | 'all'
  flows: FlowName[] | 'all'
  settings: (ClaudeSetting | 'own')[]
  runs: number
  out: string
  estimateFrom?: string
  approve?: number
  baselineFrom?: [string, string]
  compareWith?: string
  baseline?: string
  judge: boolean
}

const MODES = 'choose one of --dry-run, --write-baseline, --compare, or a paid run'
const OWN =
  "own cannot be combined with explicit settings: an own run records each flow's own setting and would merge with that setting's sweep"
const RUNS = '--runs must be a positive whole number'
const APPROVE = '--approve must be a dollar amount, like 13.42'

/**
 * The only settings a sweep may send: Opus or Sonnet 5.5 at medium, high or xhigh. Nothing else
 * parses — not Haiku, not Fable, not `low` or `max` — so a sweep cannot reach a model or an effort
 * the app does not use.
 */
const MODELS: Record<string, ClaudeModel> = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5' }
const EFFORTS: readonly string[] = ['medium', 'high', 'xhigh'] satisfies Effort[]

/** One `--settings` entry: `own`, or `model/effort` in short names and lower case. */
function settingOf(token: string): ClaudeSetting | 'own' | { error: string } {
  if (token === 'own') return 'own'
  const parts = token.split('/')
  if (parts.length !== 2 || parts.some((part) => part === '')) {
    return { error: `${token} is not a setting: write model/effort, like opus/high, or own` }
  }
  const [model, effort] = parts
  if (!Object.hasOwn(MODELS, model)) return { error: `${model} is not an allowed model: opus or sonnet` }
  if (!EFFORTS.includes(effort)) return { error: `${effort} is not an allowed effort: medium, high or xhigh` }
  return { model: MODELS[model], effort: effort as Effort }
}

/** The settings as `--settings` takes them, for the dry run's line to approve. */
export function settingsFlag(settings: (ClaudeSetting | 'own')[]): string {
  const short = (model: ClaudeModel) => Object.keys(MODELS).find((name) => MODELS[name] === model) as string
  return settings.map((s) => (s === 'own' ? 'own' : `${short(s.model)}/${s.effort}`)).join(',')
}

/** Every flow some case plans: the registry plans each one (tests/evalCases.test.ts). */
const FLOWS = new Set<string>(CASES.flatMap((c) => c.plan.map((p) => p.flow)))

export function parseArgs(argv: string[], now: Date): EvalArgs | { error: string } {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const args: EvalArgs = { mode: 'run', cases: 'all', flows: 'all', settings: ['own'], runs: 3, out: `evals/out/${stamp}`, judge: false }
  let moded = false
  const setMode = (mode: EvalArgs['mode']): boolean => {
    if (moded) return false
    moded = true
    args.mode = mode
    return true
  }
  let i = 0
  // A flag's value, never the next flag: `--out --dry-run` must not quietly drop the dry run.
  const next = (): string | undefined => {
    const value = argv[i]
    if (value === undefined || value.startsWith('--')) return undefined
    i++
    return value
  }
  // A flag given twice is refused rather than one silently winning: `--approve 5 --approve 1000`.
  const given = new Set<string>()
  while (i < argv.length) {
    const flag = argv[i++]
    if (given.has(flag)) return { error: `${flag} is given twice` }
    given.add(flag)
    const needs = { error: `${flag} needs a value` }
    switch (flag) {
      case '--dry-run':
        if (!setMode('dry-run')) return { error: MODES }
        break
      case '--judge':
        args.judge = true
        break
      case '--cases': {
        const value = next()
        if (value === undefined) return needs
        const ids = value.split(',')
        const unknown = ids.find((id) => !CASES.some((c) => c.id === id))
        if (unknown !== undefined) return { error: `unknown case ${unknown}` }
        args.cases = ids
        break
      }
      case '--flows': {
        const value = next()
        if (value === undefined) return needs
        const names = value.split(',')
        const unknown = names.find((name) => !FLOWS.has(name))
        if (unknown !== undefined) return { error: `unknown flow ${unknown}` }
        args.flows = names as FlowName[]
        break
      }
      case '--levels':
        return { error: '--levels is replaced by --settings' }
      case '--settings': {
        const value = next()
        if (value === undefined) return needs
        const tokens = value.split(',')
        if (tokens.includes('own') && tokens.some((token) => token !== 'own')) return { error: OWN }
        const settings: EvalArgs['settings'] = []
        for (const token of tokens) {
          const setting = settingOf(token)
          if (typeof setting === 'object' && 'error' in setting) return setting
          settings.push(setting)
        }
        const twice = tokens.find((token, k) => tokens.indexOf(token) !== k)
        if (twice !== undefined) return { error: `a setting is listed twice: ${twice}` }
        args.settings = settings
        break
      }
      case '--runs': {
        const value = next()
        if (value === undefined || !/^[1-9]\d*$/.test(value)) return { error: RUNS }
        args.runs = Number(value)
        break
      }
      case '--out': {
        const value = next()
        if (value === undefined) return needs
        args.out = value
        break
      }
      case '--estimate-from': {
        const value = next()
        if (value === undefined) return needs
        args.estimateFrom = value
        break
      }
      case '--approve': {
        // Dollars and cents only: a figure finer than a cent could show the same as the ceiling it is under.
        const value = next()
        if (value === undefined || !/^\d+(\.\d{1,2})?$/.test(value) || !(Number(value) > 0)) return { error: APPROVE }
        args.approve = Number(value)
        break
      }
      case '--write-baseline': {
        if (!setMode('write-baseline')) return { error: MODES }
        const a = next()
        const b = next()
        if (a === undefined || b === undefined) return needs
        if ([a, b].some((file) => file.endsWith('results.partial.json'))) {
          return { error: 'a partial result cannot become a baseline' }
        }
        args.baselineFrom = [a, b]
        break
      }
      case '--compare': {
        if (!setMode('compare')) return { error: MODES }
        const value = next()
        if (value === undefined) return needs
        args.compareWith = value
        break
      }
      case '--baseline': {
        const value = next()
        if (value === undefined) return needs
        args.baseline = value
        break
      }
      default:
        return { error: `unknown flag ${flag}` }
    }
  }
  if (args.baseline !== undefined && args.mode !== 'compare') return { error: '--baseline goes with --compare' }
  return args
}

/**
 * The ceiling as an `--approve` figure: the smallest whole cent not below it, as the approval check
 * compares them. `ceiling * 100` can land a hair off the cent it stands for (4.2 * 100 is
 * 420.00000000000006), so the cents on either side are checked too.
 */
export function approveFigure(totalCeilingUsd: number): string {
  const cents = Math.ceil(totalCeilingUsd * 100)
  const smallest = [cents - 1, cents, cents + 1].find((c) => c / 100 >= totalCeilingUsd) as number
  return (smallest / 100).toFixed(2)
}

/** A ceiling no figure can be approved against: one that is not a finite number of at least 0. */
export function ceilingProblem(totalCeilingUsd: number): string | null {
  return Number.isFinite(totalCeilingUsd) && totalCeilingUsd >= 0 ? null : "the estimate's ceiling is not a number: nothing was run"
}

/** Compares the unrounded ceiling; every doubt refuses. */
export function approvalProblem(totalCeilingUsd: number, approve: number | undefined): string | null {
  const notANumber = ceilingProblem(totalCeilingUsd)
  if (notANumber) return notANumber
  if (approve === undefined) return 'a paid run needs --approve <usd>: run --dry-run first and approve its ceiling'
  if (approve >= totalCeilingUsd) return null
  return `the ceiling $${approveFigure(totalCeilingUsd)} is over the approved $${approve.toFixed(2)}: run --dry-run and approve again`
}

/**
 * A model without prices would be priced at nothing and understate the figure, and the harness
 * exists to be run after a model change. Names every model the run would send that `priced` lacks.
 */
export function modelProblem(appModels: string[], priced: ReadonlySet<string>): string | null {
  const unpriced = [...new Set(appModels)].filter((model) => !priced.has(model))
  if (unpriced.length === 0) return null
  return `no prices for ${unpriced.join(', ')} in scripts/eval/estimate.ts: add them to PRICES before estimating`
}

/**
 * A provider's 403 for a suspended key echoes the key in its message: Google's `AIza…` and
 * Anthropic's `sk-ant-…`. It works line by line: a key split across a line break is not seen. A
 * key cut off at the end of the text, as cutting a label to 200 characters can leave one, is
 * masked however little of it is left after its prefix.
 */
export function redact(text: string): string {
  return text.replace(/AIza[0-9A-Za-z_-]{10,}|AIza[0-9A-Za-z_-]{0,9}$|sk-ant-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{0,7}$/g, '[KEY]')
}

/** The registry's case ids that `covered` lacks. */
export function uncoveredCases(covered: string[], registryIds: string[]): string[] {
  return registryIds.filter((id) => !covered.includes(id))
}

// JSON turns NaN into null: a null in a baseline would ungate its metric, and `writeBaseline`'s mean reads one as 0.
// Every number is a count, a rate, tokens or seconds, so none is negative.
const finite = z.number().finite().nonnegative()
/**
 * A Claude run's files say `claude` and key each row by setting; the baseline is found as
 * evals/baseline/claude.json. A Gemini file keys its rows by thinking level and counts thought
 * tokens apart: refused here, so it is read beside a Claude run's, never compared with or priced from.
 */
const model = z.literal(RESULTS_MODEL, {
  errorMap: () => ({
    message:
      "not a Claude run: a file from before the move to Claude is keyed by thinking level, and is read beside a Claude run's, never compared with it or estimated from",
  }),
})
const metrics = z.object({
  invocations: finite,
  firstAttemptGuardPass: finite.nullable(),
  correctionRate: finite.nullable(),
  refusalRate: finite,
  refusals: z.object({ guard: finite, schema: finite, transport: finite, refused: finite, error: finite }),
  schemaRetryRate: finite,
  transientRetries: finite,
  fallbackServed: finite,
  dropped: z.record(z.string(), finite),
  labels: z.record(z.string(), z.array(z.string().max(160).regex(LABEL))).optional(),
  secondsP50: finite,
  secondsP95: finite,
  tokens: z.object({ input: finite, output: finite, cacheRead: finite, cacheWrite: finite }),
})
const byFlowAndSetting = <T extends z.ZodTypeAny>(entry: T) => z.record(z.string(), z.record(z.string(), entry))

const resultsFile = z.object({
  schema: z.literal(1),
  model,
  runAt: z.string(),
  runs: finite,
  cases: z.array(z.string()),
  skipped: z.array(z.string()),
  flows: byFlowAndSetting(metrics),
})

const baselineFile = z.object({
  schema: z.literal(1),
  model,
  from: z.tuple([z.string(), z.string()]),
  runs: finite,
  flows: byFlowAndSetting(z.object({ value: metrics, noise: z.record(z.string(), finite) })),
})

/** The first problem, by flow, setting and metric where it lies under `flows`. */
function problemOf(schema: z.ZodTypeAny, value: unknown): string | null {
  const parsed = schema.safeParse(value)
  if (parsed.success) return null
  const { path, message } = parsed.error.issues[0]
  const where = path[0] === 'flows' && path.length > 3 ? `${path[1]} ${path[2]} ${path.slice(3).join('.')}` : path.join('.') || 'the file'
  return `${where}: ${message}`
}

/** Refuses a partial result by its content, whatever its file is called. */
export function resultsFileProblem(value: unknown): string | null {
  if (typeof value === 'object' && value !== null && (value as { partial?: unknown }).partial !== undefined) {
    return 'a partial result is not a measurement'
  }
  return problemOf(resultsFile, value)
}

export function baselineFileProblem(value: unknown): string | null {
  return problemOf(baselineFile, value)
}
