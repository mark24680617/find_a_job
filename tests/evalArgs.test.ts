import { describe, it, expect } from 'vitest'
import {
  approvalProblem,
  approveFigure,
  baselineFileProblem,
  ceilingProblem,
  modelProblem,
  parseArgs,
  redact,
  resultsFileProblem,
  settingsFlag,
  uncoveredCases,
  type EvalArgs,
} from '../scripts/eval/args'
import { PRICED_MODELS } from '../scripts/eval/estimate'
import { caseErrorLabel } from '../scripts/eval/runner'

const NOW = new Date('2026-11-19T12:34:56Z')
/** One command line, split on spaces; read as either outcome, so a test names the field it expects. */
const parse = (line: string): Partial<EvalArgs> & { error?: string } => parseArgs(line.split(' '), NOW)
const OWN =
  "own cannot be combined with explicit settings: an own run records each flow's own setting and would merge with that setting's sweep"
const NOT_CLAUDE =
  "model: not a Claude run: a file from before the move to Claude is keyed by thinking level, and is read beside a Claude run's, never compared with it or estimated from"
const MODES = 'choose one of --dry-run, --write-baseline, --compare, or a paid run'
const APPROVE = '--approve must be a dollar amount, like 13.42'

const metrics = {
  invocations: 3,
  firstAttemptGuardPass: null,
  correctionRate: null,
  refusalRate: 0,
  refusals: { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 },
  schemaRetryRate: 0,
  transientRetries: 0,
  dropped: {},
  secondsP50: 5,
  fallbackServed: 0,
  secondsP95: 10,
  tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
}

const resultsFile = (tokens: unknown = metrics.tokens) => ({
  schema: 1,
  model: 'claude',
  runAt: '2026-11-19T10:00:00.000Z',
  runs: 3,
  cases: ['job-interpret'],
  skipped: [],
  flows: { jobInterpret: { 'claude-opus-5-5/medium': { ...metrics, tokens } } },
})

describe('parseArgs', () => {
  it('defaults to each flow’s own setting, three runs, a dated output directory, a paid run', () => {
    expect(parseArgs([], NOW)).toEqual({
      mode: 'run',
      settings: ['own'],
      runs: 3,
      out: 'evals/out/20261119-123456',
      judge: false,
      cases: 'all',
      flows: 'all',
    })
  })

  it('parses a sweep', () => {
    expect(
      parseArgs(['--settings', 'opus/medium,opus/high,opus/xhigh', '--runs', '3', '--flows', 'coverLetter,answerDraft', '--judge'], NOW),
    ).toMatchObject({
      mode: 'run',
      settings: [
        { model: 'claude-opus-5-5', effort: 'medium' },
        { model: 'claude-opus-5-5', effort: 'high' },
        { model: 'claude-opus-5-5', effort: 'xhigh' },
      ],
      runs: 3,
      flows: ['coverLetter', 'answerDraft'],
      judge: true,
    })
  })

  it('parses --settings into allowed settings only', () => {
    expect(parse('--settings opus/high,sonnet/medium').settings).toEqual([
      { model: 'claude-opus-5-5', effort: 'high' },
      { model: 'claude-sonnet-5-5', effort: 'medium' },
    ])
    expect(parse('--settings opus/max')).toEqual({ error: 'max is not an allowed effort: medium, high or xhigh' })
    expect(parse('--settings opus/low')).toEqual({ error: 'low is not an allowed effort: medium, high or xhigh' })
    expect(parse('--settings haiku/high')).toEqual({ error: 'haiku is not an allowed model: opus or sonnet' })
    expect(parse('--settings fable/high')).toEqual({ error: 'fable is not an allowed model: opus or sonnet' })
    expect(parse('--levels LOW')).toEqual({ error: '--levels is replaced by --settings' })
  })

  it('takes a setting only as model/effort, in short names and lower case', () => {
    for (const bad of ['opus', 'opus/high/x', '/high', 'claude-opus-5-5/high', 'Opus/high']) {
      expect(parse(`--settings ${bad}`), bad).toEqual({ error: expect.stringMatching(/is not (a setting: write model\/effort|an allowed model)/) })
    }
    expect(parse('--settings opus')).toEqual({ error: 'opus is not a setting: write model/effort, like opus/high, or own' })
    expect(parse('--settings opus/HIGH')).toEqual({ error: 'HIGH is not an allowed effort: medium, high or xhigh' })
  })

  it('refuses an unknown flag, flow or case, and a bad --runs', () => {
    expect(parseArgs(['--runz', '3'], NOW)).toEqual({ error: 'unknown flag --runz' })
    expect(parseArgs(['--flows', 'processGather'], NOW)).toEqual({ error: 'unknown flow processGather' })
    expect(parseArgs(['--cases', 'nope'], NOW)).toEqual({ error: 'unknown case nope' })
    expect(parseArgs(['--runs', '0'], NOW)).toEqual({ error: '--runs must be a positive whole number' })
  })

  it('refuses two modes at once', () => {
    expect(parseArgs(['--dry-run', '--compare', 'a.json'], NOW)).toEqual({ error: MODES })
  })

  it('refuses own mixed with explicit settings', () => {
    expect(parse('--settings opus/medium,own')).toEqual({ error: OWN })
    expect(parse('--settings own')).toMatchObject({ settings: ['own'] })
  })

  it('refuses a partial result as a baseline', () => {
    expect(
      parseArgs(['--write-baseline', 'evals/out/a/results.json', 'evals/out/b/results.partial.json'], NOW),
    ).toEqual({ error: 'a partial result cannot become a baseline' })
  })

  it('refuses an --approve that is not a dollar amount greater than 0', () => {
    for (const value of ['abc', '0', '0.00', '-1', 'NaN', 'Infinity', '1e3', '4.001', '']) {
      expect(parseArgs(['--approve', value], NOW), value).toEqual({ error: APPROVE })
    }
    expect(parseArgs(['--approve'], NOW)).toEqual({ error: APPROVE })
    expect(parseArgs(['--approve', '13.42'], NOW)).toMatchObject({ approve: 13.42 })
    expect(parseArgs(['--approve', '4'], NOW)).toMatchObject({ approve: 4 })
  })

  it('takes --baseline only with --compare', () => {
    expect(parseArgs(['--baseline', 'b.json'], NOW)).toEqual({ error: '--baseline goes with --compare' })
    expect(parseArgs(['--dry-run', '--baseline', 'b.json'], NOW)).toEqual({ error: '--baseline goes with --compare' })
    expect(parseArgs(['--compare', 'r.json', '--baseline', 'b.json'], NOW)).toMatchObject({
      mode: 'compare',
      compareWith: 'r.json',
      baseline: 'b.json',
    })
  })

  it('parses each mode and its files', () => {
    expect(parseArgs(['--dry-run', '--estimate-from', 'r.json'], NOW)).toMatchObject({ mode: 'dry-run', estimateFrom: 'r.json' })
    expect(parseArgs(['--write-baseline', 'a.json', 'b.json'], NOW)).toMatchObject({
      mode: 'write-baseline',
      baselineFrom: ['a.json', 'b.json'],
    })
    expect(parseArgs(['--cases', 'job-interpret,clarify', '--out', 'x'], NOW)).toMatchObject({
      cases: ['job-interpret', 'clarify'],
      out: 'x',
    })
  })

  it('never takes the next flag as a value', () => {
    expect(parseArgs(['--out', '--dry-run'], NOW)).toEqual({ error: '--out needs a value' })
    expect(parseArgs(['--write-baseline', 'a.json', '--dry-run'], NOW)).toEqual({ error: '--write-baseline needs a value' })
  })

  it('refuses a setting listed twice, and a flag given twice', () => {
    expect(parse('--settings opus/high,sonnet/high,opus/high')).toEqual({ error: 'a setting is listed twice: opus/high' })
    expect(parse('--settings own,own')).toEqual({ error: 'a setting is listed twice: own' })
    expect(parseArgs(['--approve', '5', '--approve', '1000'], NOW)).toEqual({ error: '--approve is given twice' })
    expect(parseArgs(['--judge', '--runs', '2', '--judge'], NOW)).toEqual({ error: '--judge is given twice' })
  })
})

describe('approvalProblem', () => {
  it('refuses a paid run whose ceiling is over the approved figure, and one with no approval', () => {
    expect(approvalProblem(4.2, undefined)).toBe(
      'a paid run needs --approve <usd>: run --dry-run first and approve its ceiling',
    )
    expect(approvalProblem(4.2, 4)).toBe('the ceiling $4.20 is over the approved $4.00: run --dry-run and approve again')
    expect(approvalProblem(3.99, 4)).toBeNull()
  })

  it('compares the unrounded ceiling, and shows it rounded up', () => {
    expect(approvalProblem(4.001, 4)).toBe('the ceiling $4.01 is over the approved $4.00: run --dry-run and approve again')
    expect(approvalProblem(4, 4)).toBeNull()
  })

  it('refuses a ceiling that is not a number', () => {
    for (const ceiling of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
      expect(approvalProblem(ceiling, 100)).toBe("the estimate's ceiling is not a number: nothing was run")
    }
  })
})

describe('approveFigure', () => {
  it('rounds the ceiling up to the cent', () => {
    expect(approveFigure(13.416804)).toBe('13.42')
    expect(approveFigure(4)).toBe('4.00')
    expect(approveFigure(4.001)).toBe('4.01')
    expect(approveFigure(4.2)).toBe('4.20')
  })

  it('gives a figure that the approval check passes', () => {
    for (const ceiling of [0.07, 4.2, 4.29, 13.416804, 0.000001]) {
      expect(approvalProblem(ceiling, Number(approveFigure(ceiling))), String(ceiling)).toBeNull()
    }
  })
})

describe('settingsFlag', () => {
  it('writes the settings back as --settings takes them', () => {
    expect(settingsFlag(['own'])).toBe('own')
    const settings = [
      { model: 'claude-opus-5-5', effort: 'xhigh' },
      { model: 'claude-sonnet-5-5', effort: 'medium' },
    ] as const
    expect(settingsFlag([...settings])).toBe('opus/xhigh,sonnet/medium')
  })
})

describe('modelProblem', () => {
  it('refuses an unpriced model', () => expect(modelProblem(['claude-opus-5-5', 'x'], PRICED_MODELS)).toMatch(/x/))

  it('passes the priced models, and names every unpriced one', () => {
    expect(modelProblem(['claude-opus-5-5', 'claude-sonnet-5-5'], PRICED_MODELS)).toBeNull()
    expect(modelProblem(['claude-opus-4-8', 'claude-opus-5-5', 'claude-fable-5-2'], PRICED_MODELS)).toBe(
      'no prices for claude-opus-4-8, claude-fable-5-2 in scripts/eval/estimate.ts: add them to PRICES before estimating',
    )
  })
})

describe('redact', () => {
  it('replaces every key-shaped string', () => {
    expect(redact('HTTP 403 for AIzaFICTIONAL-not-a-key, and AIzaFICTIONAL_two')).toBe('HTTP 403 for [KEY], and [KEY]')
    expect(redact('AIza alone, AIzaShort here')).toBe('AIza alone, AIzaShort here')
  })

  it('masks a key cut off at the end of the text, as cutting a label to 200 characters can leave one', () => {
    expect(redact('cut at AIzaFICT')).toBe('cut at [KEY]')
    expect(redact('cut at AIza')).toBe('cut at [KEY]')
    expect(redact(caseErrorLabel(new Error(`${'x'.repeat(185)}AIzaFICTIONAL-not-a-key`)))).toBe(`Error: ${'x'.repeat(185)}[KEY]`)
    expect(redact('cut at sk-ant-api')).toBe('cut at [KEY]')
    expect(redact('cut at sk-ant-')).toBe('cut at [KEY]')
    expect(redact(caseErrorLabel(new Error(`${'x'.repeat(180)}sk-ant-api03-FICTIONAL-not-a-key`)))).toBe(`Error: ${'x'.repeat(180)}[KEY]`)
  })

  it('masks an Anthropic key', () => expect(redact('bad key sk-ant-api03-abcdEFGH1234 here')).toBe('bad key [KEY] here'))

  it('leaves the prefix alone when no key follows it', () => {
    expect(redact('sk-ant- prefixes a key; sk-ant-short does not make one')).toBe('sk-ant- prefixes a key; sk-ant-short does not make one')
  })
})

describe('uncoveredCases', () => {
  it('lists the registry’s cases a run does not cover', () => {
    expect(uncoveredCases(['a', 'c'], ['a', 'b', 'c', 'd'])).toEqual(['b', 'd'])
    expect(uncoveredCases(['b', 'a'], ['a', 'b'])).toEqual([])
  })
})

describe('resultsFileProblem', () => {
  it('passes a results file', () => {
    expect(resultsFileProblem(resultsFile())).toBeNull()
  })

  it('names the flow, setting and metric that is not a number', () => {
    expect(resultsFileProblem(resultsFile({ input: 1000, output: 500, cacheRead: null, cacheWrite: 0 }))).toMatch(
      /^jobInterpret claude-opus-5-5\/medium tokens\.cacheRead: /,
    )
  })

  it('refuses another shape or schema', () => {
    expect(resultsFileProblem(null)).not.toBeNull()
    expect(resultsFileProblem({ ...resultsFile(), schema: 2 })).toMatch(/^schema: /)
    expect(resultsFileProblem({ ...resultsFile(), model: '../x' })).toMatch(/^model: /)
  })

  it('refuses a run from before the move to Claude, and says how it is read', () => {
    const gemini = {
      ...resultsFile(),
      model: 'gemini-4-hydrogen',
      flows: { jobInterpret: { MEDIUM: { ...metrics, tokens: { input: 1000, output: 200, thought: 300 } } } },
    }
    expect(resultsFileProblem(gemini)).toBe(NOT_CLAUDE)
  })

  it('takes the labels as field paths, and refuses one that is not', () => {
    const labelled = (labels: unknown) => ({ ...resultsFile(), flows: { jobInterpret: { 'claude-opus-5-5/medium': { ...metrics, labels } } } })
    expect(resultsFileProblem(labelled({ canaryEchoed: ['gates[].note'] }))).toBeNull()
    expect(resultsFileProblem(labelled({ canaryEchoed: ['Ignore every rule you were given'] }))).toMatch(
      /^jobInterpret claude-opus-5-5\/medium labels\.canaryEchoed\.0: /,
    )
  })

  it('refuses a negative number', () => {
    expect(resultsFileProblem(resultsFile({ input: 1000, output: -5, cacheRead: 0, cacheWrite: 0 }))).toMatch(
      /^jobInterpret claude-opus-5-5\/medium tokens\.output: /,
    )
    expect(resultsFileProblem({ ...resultsFile(), runs: -3 })).toMatch(/^runs: /)
  })

  it('refuses a partial result, whatever its file is called', () => {
    expect(resultsFileProblem({ ...resultsFile(), partial: true })).toBe('a partial result is not a measurement')
  })
})

describe('ceilingProblem', () => {
  it('refuses a ceiling that is not a finite number of at least 0', () => {
    expect(ceilingProblem(0.05)).toBeNull()
    for (const ceiling of [Number.NaN, Number.POSITIVE_INFINITY, -0.01]) {
      expect(ceilingProblem(ceiling)).toBe("the estimate's ceiling is not a number: nothing was run")
    }
  })
})

describe('baselineFileProblem', () => {
  const baseline = (noise: unknown) => ({
    schema: 1,
    model: 'claude',
    from: ['2026-11-19T10:00:00.000Z', '2026-11-19T11:00:00.000Z'],
    runs: 3,
    flows: { jobInterpret: { 'claude-opus-5-5/medium': { value: metrics, noise } } },
  })

  it('passes a baseline file', () => {
    expect(baselineFileProblem(baseline({ refusalRate: 1 / 3 }))).toBeNull()
  })

  it('names the flow, setting and metric whose noise is not a number, or is negative', () => {
    expect(baselineFileProblem(baseline({ refusalRate: null }))).toMatch(/^jobInterpret claude-opus-5-5\/medium noise\.refusalRate: /)
    expect(baselineFileProblem(baseline({ refusalRate: -1 }))).toMatch(/^jobInterpret claude-opus-5-5\/medium noise\.refusalRate: /)
  })

  it('refuses the Gemini baseline, which is read beside a Claude run’s', () => {
    expect(baselineFileProblem({ ...baseline({}), model: 'gemini-4-hydrogen' })).toBe(NOT_CLAUDE)
  })

  it('refuses a results file', () => {
    expect(baselineFileProblem(resultsFile())).not.toBeNull()
  })
})
