/**
 * The eval command's pure pieces: its arguments, the checks between a dry run's figure and a paid
 * run, and the checks on the files it reads. No I/O.
 */
import { z } from 'genkit'
import { CASES } from './cases'
import { LABEL, type FlowName } from './metrics'

export interface EvalArgs {
  mode: 'dry-run' | 'run' | 'write-baseline' | 'compare'
  cases: string[] | 'all'
  flows: FlowName[] | 'all'
  levels: ('LOW' | 'MEDIUM' | 'HIGH' | 'own')[]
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
const XHIGH = "XHIGH cannot be sent through Genkit 1.41: the plugin's thinking-level enum stops at HIGH, so it is not swept"
const OWN =
  "own cannot be combined with explicit levels: an own run records each flow's own level and would merge with that level's sweep"
const RUNS = '--runs must be a positive whole number'
const APPROVE = '--approve must be a dollar amount, like 13.42'
const LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'OWN']

/** Every flow some case plans: the registry plans each one (tests/evalCases.test.ts). */
const FLOWS = new Set<string>(CASES.flatMap((c) => c.plan.map((p) => p.flow)))

export function parseArgs(argv: string[], now: Date): EvalArgs | { error: string } {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')
  const args: EvalArgs = { mode: 'run', cases: 'all', flows: 'all', levels: ['own'], runs: 3, out: `evals/out/${stamp}`, judge: false }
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
      case '--levels': {
        const value = next()
        if (value === undefined) return needs
        const levels = value.split(',').map((level) => level.toUpperCase())
        if (levels.includes('XHIGH')) return { error: XHIGH }
        const unknown = levels.find((level) => !LEVELS.includes(level))
        if (unknown !== undefined) return { error: `unknown level ${unknown}` }
        if (levels.includes('OWN') && levels.some((level) => level !== 'OWN')) return { error: OWN }
        args.levels = levels.map((level) => (level === 'OWN' ? 'own' : level)) as EvalArgs['levels']
        const twice = args.levels.find((level, k) => args.levels.indexOf(level) !== k)
        if (twice !== undefined) return { error: `a level is listed twice: ${twice}` }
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

/** Stale prices would understate, and the harness exists to be run after a model change. */
export function modelProblem(appModel: string, pricedModel: string): string | null {
  if (appModel === pricedModel) return null
  return `the prices in scripts/eval/estimate.ts are ${pricedModel}'s and the app now calls ${appModel}: update PRICE_PER_M and PRICED_MODEL before estimating`
}

/**
 * A provider's 403 for a suspended key echoes the key in its message. It works line by line: a
 * key split across a line break is not seen. A key cut off at the end of the text, as cutting a
 * label to 200 characters can leave one, is masked however little of it is left.
 */
export function redact(text: string): string {
  return text.replace(/AIza[0-9A-Za-z_-]{10,}|AIza[0-9A-Za-z_-]{0,9}$/g, '[KEY]')
}

/** The registry's case ids that `covered` lacks. */
export function uncoveredCases(covered: string[], registryIds: string[]): string[] {
  return registryIds.filter((id) => !covered.includes(id))
}

// JSON turns NaN into null: a null in a baseline would ungate its metric, and `writeBaseline`'s mean reads one as 0.
// Every number is a count, a rate, tokens or seconds, so none is negative.
const finite = z.number().finite().nonnegative()
// The baseline is written, and found, as evals/baseline/<model>.json.
const model = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
const metrics = z.object({
  invocations: finite,
  firstAttemptGuardPass: finite.nullable(),
  correctionRate: finite.nullable(),
  refusalRate: finite,
  refusals: z.object({ guard: finite, schema: finite, transport: finite, refused: finite, error: finite }),
  schemaRetryRate: finite,
  transientRetries: finite,
  dropped: z.record(z.string(), finite),
  labels: z.record(z.string(), z.array(z.string().max(160).regex(LABEL))).optional(),
  secondsP50: finite,
  secondsP95: finite,
  tokens: z.object({ input: finite, output: finite, thought: finite }),
})
const byFlowAndLevel = <T extends z.ZodTypeAny>(entry: T) => z.record(z.string(), z.record(z.string(), entry))

const resultsFile = z.object({
  schema: z.literal(1),
  model,
  runAt: z.string(),
  runs: finite,
  cases: z.array(z.string()),
  skipped: z.array(z.string()),
  flows: byFlowAndLevel(metrics),
})

const baselineFile = z.object({
  schema: z.literal(1),
  model,
  from: z.tuple([z.string(), z.string()]),
  runs: finite,
  flows: byFlowAndLevel(z.object({ value: metrics, noise: z.record(z.string(), finite) })),
})

/** The first problem, by flow, level and metric where it lies under `flows`. */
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
