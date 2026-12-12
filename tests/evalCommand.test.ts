import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Anthropic from '@anthropic-ai/sdk'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'genkit'
import { callClaude, ModelStop, type ClaudeModel, type ClaudeSetting, type ModelUsage } from '@/ai/claude'
import { generateStructured, type StructuredCall } from '@/ai/model'
import { runCommand } from '../scripts/eval/command'
import type { FlowName } from '../scripts/eval/metrics'
import { refusingGenerate } from '../scripts/eval/recorder'
import type { EvalCase } from '../scripts/eval/runner'
import { answer as modelAnswer } from './fixtures/modelAnswer'

const SENTINEL = 'SENTINEL-OUTPUT'
const KEYED = 'AIzaFICTIONAL-not-a-key'
const ANTHROPIC_KEYED = 'sk-ant-api03-FICTIONAL-not-a-key'
const NOT_CLAUDE =
  "model: not a Claude run: a file from before the move to Claude is keyed by thinking level, and is read beside a Claude run's, never compared with it or estimated from"
const COST = (usd: string) => `cost: at least $${usd} at each requested model's prices (a call that throws records no tokens)`
/** What the stop added beyond the usage reports it read, over how many calls. */
const ASSUMED = (usd: string, calls: number) => `plus $${usd} assumed for ${calls} calls billed beyond what their usage report shows`
const NEEDS_APPROVAL = 'a paid run needs --approve <usd>: run --dry-run first and approve its ceiling'
const NOT_A_NUMBER = "the estimate's ceiling is not a number: nothing was run"
/** Every name a call could take a key from: Claude's, and the three the Gemini plugin reads. */
const KEY_NAMES = ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY']

let root: string
let lines: string[]
let sent: number
let asked: number

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eval-command-'))
  lines = []
  sent = 0
  asked = 0
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

/** A run's output directory under the temporary repo root. */
const out = (name = 'run') => join(root, 'evals', 'out', name)
const paid = ['--approve', '100', '--runs', '1']
const approved = [...paid, '--out', 'evals/out/run']

const Word = z.object({ word: z.string() })
/** One structured call at `setting`, Opus medium unless named; a retry, should one happen, does not pause. */
const sayWordAt = (setting: ClaudeSetting) => (generate: StructuredCall) =>
  generateStructured({ parts: [{ text: 'Say a word.' }], schema: Word, setting }, generate, async () => {})
const sayWord = sayWordAt({ model: 'claude-opus-5-5', effort: 'medium' })

/** One call's usage; Claude counts its thinking inside `output`. */
const usage = (output: number): ModelUsage => ({ input: 10, output, cacheRead: 0, cacheWrite: 0 })

/** Refuses every call the way capture mode does, so the app's retry policy never pauses. */
const refusing = refusingGenerate()
const refusingInner: StructuredCall = async (options) => {
  sent++
  return refusing(options)
}
/** Answers as the model each request asked for, so no call reads as one the refusal fallback served. */
const answering: StructuredCall = async (options) => {
  sent++
  return modelAnswer({ word: SENTINEL }, { model: options.setting.model, usage: usage(7) })
}

/** Two independent invocations, the second judged. */
const synthetic = (over: Partial<EvalCase> = {}): EvalCase => ({
  id: 'syn',
  requires: [],
  plan: [
    { flow: 'jobInterpret', count: 1 },
    { flow: 'answerDraft', count: 1 },
  ],
  judged: ['answerDraft'],
  context: () => ({ question: 'A fictional question' }),
  run: async (ctx) => {
    await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
    await ctx.invoke({ flow: 'answerDraft', judge: true }, sayWord)
  },
  ...over,
})

/** The person at the terminal, typing `typed` when asked (null: Ctrl-D or Ctrl-C). */
const typing = (typed: string | null) => async () => {
  asked++
  return typed
}

/** By default the owner is at the terminal and types the run's own `--approve` figure, as the prompt shows it. */
const run = (argv: string[], over: Partial<Parameters<typeof runCommand>[1]> = {}) =>
  runCommand(argv, {
    inner: refusingInner,
    now: () => new Date('2026-11-19T12:34:56Z'),
    print: (line) => lines.push(line),
    repoRoot: root,
    hasKey: true,
    random: () => 0.5,
    scrubKeys: () => {},
    cases: [synthetic()],
    confirm: typing(Number(argv[argv.indexOf('--approve') + 1]).toFixed(2)),
    ...over,
  })

const put = (name: string, value: unknown): string => {
  const path = join(root, name)
  writeFileSync(path, JSON.stringify(value))
  return path
}

/** The figure a dry run of this scope prints to approve. */
async function figureFor(argv: string[]): Promise<string> {
  lines = []
  expect(await run(['--dry-run', ...argv])).toBe(0)
  const figure = /^to run exactly this: --approve (\d+\.\d\d) /.exec(lines.at(-1) ?? '')?.[1]
  expect(figure).toBeDefined()
  lines = []
  return figure as string
}

const metrics = {
  invocations: 3,
  firstAttemptGuardPass: null,
  correctionRate: null,
  refusalRate: 0,
  refusals: { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 },
  schemaRetryRate: 0,
  transientRetries: 0,
  fallbackServed: 0,
  dropped: {},
  secondsP50: 5,
  secondsP95: 10,
  tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
}

/** A Claude run's results file, keyed by setting as a run writes one. */
const measured = (tokens = metrics.tokens) => ({
  schema: 1,
  model: 'claude',
  runAt: '2026-11-19T10:00:00.000Z',
  runs: 3,
  cases: ['syn'],
  skipped: [],
  flows: { jobInterpret: { 'claude-opus-5-5/medium': { ...metrics, tokens } } },
})

/** A registry whose one flow is jobInterpret, so a results file recording that flow alone covers it whole. */
const jobOnly: EvalCase[] = [
  synthetic({
    plan: [{ flow: 'jobInterpret', count: 1 }],
    judged: [],
    context: undefined,
    run: async (ctx) => {
      await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
    },
  }),
]

describe('runCommand: the dry run and the checks before a paid call', () => {
  it('dry-runs the real registry, sending nothing', async () => {
    // No key the plugin could read, should a case pass a call through to it.
    for (const name of KEY_NAMES) vi.stubEnv(name, '')
    // Filtered: the registry's take-home cases read files under docs/, which no test may read.
    expect(await run(['--dry-run', '--cases', 'interview-relative'], { cases: undefined })).toBe(0)
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --settings own --runs 3 --cases interview-relative$/)
    expect(sent).toBe(0)
  })

  it('prices a dry run and prints the figure to approve, sending nothing', async () => {
    expect(await run(['--dry-run'])).toBe(0)
    expect(lines.join('\n')).toContain('expected: $')
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --settings own --runs 3$/)
    expect(sent).toBe(0)
  })

  it('quotes a value in the --approve line that the shell would split', async () => {
    const path = put('my results.json', measured())
    expect(await run(['--dry-run', '--estimate-from', path])).toBe(0)
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --settings own --runs 3 --estimate-from '.+'$/)
    expect(lines.at(-1)?.endsWith(` --estimate-from '${path}'`)).toBe(true)
  })

  it('refuses a paid run with no --approve, before any call', async () => {
    expect(await run(['--out', out()], { inner: answering })).toBe(1)
    expect(lines).toContain(NEEDS_APPROVAL)
    expect(sent).toBe(0)
    expect(existsSync(out())).toBe(false)
  })

  it('refuses a paid run approved below its ceiling, before any call', async () => {
    expect(await run(['--approve', '0.01', '--out', out()], { inner: answering })).toBe(1)
    expect(lines.at(-1)).toMatch(/^the ceiling \$\d+\.\d\d is over the approved \$0\.01: run --dry-run and approve again$/)
    expect(sent).toBe(0)
    expect(existsSync(out())).toBe(false)
  })

  it('refuses more runs than the approved figure priced, and runs as many as it priced', async () => {
    const one = await figureFor(['--runs', '1'])
    expect(await run(['--runs', '2', '--approve', one, '--out', out('a')], { inner: answering })).toBe(1)
    expect(lines.at(-1)).toMatch(/^the ceiling \$\d+\.\d\d is over the approved \$/)
    expect(sent).toBe(0)
    const two = await figureFor(['--runs', '2'])
    expect(await run(['--runs', '2', '--approve', two, '--out', out('b')], { inner: answering })).toBe(0)
    expect(sent).toBe(2 * 2)
  })

  it('refuses more settings than the approved figure priced, and runs as many as it priced', async () => {
    const one = await figureFor(['--settings', 'opus/medium', '--runs', '1'])
    expect(await run(['--settings', 'opus/medium,sonnet/high', '--runs', '1', '--approve', one, '--out', out('a')], { inner: answering })).toBe(1)
    expect(lines.at(-1)).toMatch(/^the ceiling \$\d+\.\d\d is over the approved \$/)
    expect(sent).toBe(0)
    const both = await figureFor(['--settings', 'opus/medium,sonnet/high', '--runs', '1'])
    expect(await run(['--settings', 'opus/medium,sonnet/high', '--runs', '1', '--approve', both, '--out', out('b')], { inner: answering })).toBe(0)
    expect(sent).toBe(2 * 2)
  })

  it('refuses a flow whose model it has no prices for, before it prices or sends anything', async () => {
    const UNPRICED = 'no prices for claude-opus-9 in scripts/eval/estimate.ts: add them to PRICES before estimating'
    // A model a flow might name one day, which the types do not yet admit.
    const ahead = synthetic({
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        await ctx.invoke({ flow: 'jobInterpret' }, sayWordAt({ model: 'claude-opus-9' as ClaudeModel, effort: 'high' }))
      },
    })
    expect(await run(['--dry-run'], { cases: [ahead] })).toBe(1)
    expect(lines).toEqual([UNPRICED])
    lines = []
    expect(await run(approved, { cases: [ahead], inner: answering })).toBe(1)
    expect(lines).toEqual([UNPRICED])
    expect(asked).toBe(0)
    expect(sent).toBe(0)
    expect(existsSync(out())).toBe(false)
  })

  it('refuses a ceiling that is not a number, dry or paid', async () => {
    // A flow the estimate's assumptions do not know prices at NaN.
    const unpriced = synthetic({
      plan: [{ flow: 'processGather' as FlowName, count: 1 }],
      judged: [],
      run: async (ctx) => {
        await ctx.invoke({ flow: 'processGather' as FlowName }, sayWord)
      },
    })
    expect(await run(['--dry-run'], { cases: [unpriced] })).toBe(1)
    expect(lines.at(-1)).toBe(NOT_A_NUMBER)
    expect(lines.filter((line) => line.startsWith('to run exactly this'))).toEqual([])
    lines = []
    expect(await run(approved, { cases: [unpriced], inner: answering })).toBe(1)
    expect(lines.at(-1)).toBe(NOT_A_NUMBER)
    expect(sent).toBe(0)
  })

  it('refuses an approved run with no key in the environment, before any call', async () => {
    expect(await run(approved, { hasKey: false, inner: answering })).toBe(1)
    expect(lines.at(-1)).toBe(
      'no ANTHROPIC_API_KEY in the environment: launch with npx tsx --env-file=.env.local scripts/eval-flows.ts …',
    )
    expect(sent).toBe(0)
  })

  it('refuses a judged run whose output is outside evals/out/, before any call', async () => {
    expect(await run([...paid, '--judge', '--out', join(root, 'elsewhere')], { inner: answering })).toBe(1)
    expect(lines.at(-1)).toBe('the judging export is written only under evals/out/')
    expect(sent).toBe(0)
  })

  it('refuses an output directory that already holds a run’s results, before any call', async () => {
    mkdirSync(out(), { recursive: true })
    writeFileSync(join(out(), 'results.json'), '{}')
    expect(await run(approved, { inner: answering })).toBe(1)
    expect(lines.at(-1)).toBe(`${out()} already holds a run's results: choose another --out`)
    expect(sent).toBe(0)
  })

  it('refuses an --out that names a file, or lies under one, before any call', async () => {
    const file = put('taken', 'not a directory')
    for (const target of [file, join(file, 'run')]) {
      lines = []
      expect(await run([...paid, '--out', target], { inner: answering })).toBe(1)
      expect(lines.at(-1)).toContain(`${target} cannot be used as the output directory: Error: `)
    }
    expect(sent).toBe(0)
  })

  it('refuses a scope with nothing to run', async () => {
    expect(await run(['--dry-run', '--flows', 'profileIngest'])).toBe(1)
    expect(lines).toEqual(['nothing to run: no case in scope has an invocation to make'])
  })

  it('refuses an estimate from a run before Claude, from a file it cannot read, or holding a negative number', async () => {
    const gemini = put('gemini.json', { ...measured(), model: 'gemini-4-hydrogen' })
    expect(await run(['--dry-run', '--estimate-from', gemini])).toBe(1)
    expect(lines).toEqual([`${gemini}: ${NOT_CLAUDE}`])
    lines = []
    expect(await run(['--dry-run', '--estimate-from', join(root, 'absent.json')])).toBe(1)
    expect(lines).toEqual([`cannot read ${join(root, 'absent.json')}`])
    lines = []
    const negative = put('negative.json', measured({ input: 1000, output: -300, cacheRead: 0, cacheWrite: 0 }))
    expect(await run(['--dry-run', '--estimate-from', negative])).toBe(1)
    expect(lines).toEqual([expect.stringMatching(/jobInterpret claude-opus-5-5\/medium tokens\.output: /)])
  })

  it('prices from a Claude run’s measured output, keyed by setting', async () => {
    const guessed = await figureFor(['--runs', '1'])
    const heavy = put('heavy.json', measured({ input: 1000, output: 60_000, cacheRead: 0, cacheWrite: 0 }))
    expect(await run(['--dry-run', '--runs', '1', '--estimate-from', heavy])).toBe(0)
    expect(lines.join('\n')).toContain('measured output per call, answer and thinking together: jobInterpret claude-opus-5-5/medium 60,000')
    const figure = /--approve (\d+\.\d\d) /.exec(lines.at(-1) ?? '')?.[1]
    expect(Number(figure)).toBeGreaterThan(Number(guessed))
  })

  it('redacts a key-shaped string from every line it prints', async () => {
    expect(await run(['--cases', KEYED])).toBe(1)
    expect(lines).toEqual(['unknown case [KEY]'])
    lines = []
    expect(await run(['--cases', ANTHROPIC_KEYED])).toBe(1)
    expect(lines).toEqual(['unknown case [KEY]'])
  })

  it('prints every control character but a line break, C0, DEL and C1 alike, as ?', async () => {
    expect(await run(['--cases', 'a\u001b[2J\u0007\u007f\u0085\u009b\rb'])).toBe(1)
    expect(lines).toEqual(['unknown case a?[2J?????b'])
  })
})

describe('runCommand: a paid run over synthetic cases', () => {
  /** A case whose own code throws, in capture and in a paid run alike. */
  const broken: EvalCase = {
    id: 'broken',
    requires: [],
    plan: [{ flow: 'jobInterpret', count: 1 }],
    judged: [],
    run: async () => {
      throw new Error('the case broke')
    },
  }

  /** A case whose own code throws only on an answer: capture passes, a paid run fails. */
  const breaksOnAnswer: EvalCase = {
    id: 'observer',
    requires: [],
    plan: [{ flow: 'jobInterpret', count: 1 }],
    judged: [],
    run: async (ctx) => {
      const answer = await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
      if (answer !== undefined) throw new Error(`the observer broke on ${KEYED}`)
    },
  }

  const partial = () => JSON.parse(readFileSync(join(out(), 'results.partial.json'), 'utf8')) as { partial?: unknown }

  it('writes the results, then the blind export, and keeps every output out of the results and the log', async () => {
    expect(await run([...approved, '--judge'], { inner: answering })).toBe(0)
    const results = readFileSync(join(out(), 'results.json'), 'utf8')
    expect(results).not.toContain(SENTINEL)
    expect(JSON.parse(results)).not.toHaveProperty('partial')
    const judging = readdirSync(join(out(), 'judging'))
    const items = judging.filter((file) => /^item-[0-9a-f]{8}\.json$/.test(file))
    expect(items).toHaveLength(1)
    expect(judging.filter((file) => file === 'context-syn.json')).toHaveLength(1)
    expect(judging).toHaveLength(2)
    expect(readFileSync(join(out(), 'judging', items[0]), 'utf8')).toContain(SENTINEL)
    expect(existsSync(join(out(), 'judging-key.json'))).toBe(true)
    expect(judging.filter((file) => /key/i.test(file))).toEqual([])
    expect(lines.filter((line) => line.includes(SENTINEL))).toEqual([])
    expect(lines.filter((line) => /^syn (jobInterpret|answerDraft) claude-opus-5-5\/medium run 1: initial, 0\.0 s$/.test(line))).toHaveLength(2)
  })

  it('runs exactly what it priced', async () => {
    expect(await run(['--approve', '100', '--runs', '2', '--out', 'evals/out/run'], { inner: answering })).toBe(0)
    expect(sent).toBe(2 * 2)
  })

  it('leaves a run under the approved figure with honest usage as it was, byte for byte', async () => {
    expect(await run(approved, { inner: answering })).toBe(0)
    expect(sent).toBe(2)
    expect(lines.slice(1)).toEqual([
      'type the approved figure, 100.00, and press Enter to send the paid calls; anything else sends none',
      'syn jobInterpret claude-opus-5-5/medium run 1: initial, 0.0 s',
      'syn answerDraft claude-opus-5-5/medium run 1: initial, 0.0 s',
      'invocations recorded: 2, refused: 0',
      'tokens: 20 input, 14 output, 0 cache read, 0 cache write',
      COST('0.0004'),
      `wrote ${join(out(), 'results.json')}`,
    ])
    const row = (guarded: boolean) => ({
      'claude-opus-5-5/medium': {
        invocations: 1,
        firstAttemptGuardPass: guarded ? 1 : null,
        correctionRate: guarded ? 0 : null,
        refusalRate: 0,
        refusals: { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 },
        schemaRetryRate: 0,
        transientRetries: 0,
        fallbackServed: 0,
        dropped: {},
        secondsP50: 0,
        secondsP95: 0,
        tokens: { input: 10, output: 7, cacheRead: 0, cacheWrite: 0 },
      },
    })
    const results = {
      schema: 1,
      model: 'claude',
      runAt: '2026-11-19T12:34:56.000Z',
      runs: 1,
      cases: ['syn'],
      skipped: [],
      flows: { jobInterpret: row(false), answerDraft: row(true) },
    }
    expect(readFileSync(join(out(), 'results.json'), 'utf8')).toBe(`${JSON.stringify(results, null, 2)}\n`)
  })

  it('counts the calls a fallback model served, and says their cost is approximate', async () => {
    const rescued: StructuredCall = async () => {
      sent++
      return modelAnswer({ word: SENTINEL }, { model: 'claude-opus-4-8', usage: usage(7) })
    }
    expect(await run(approved, { inner: rescued })).toBe(0)
    const flows = (JSON.parse(readFileSync(join(out(), 'results.json'), 'utf8')) as { flows: Record<string, Record<string, { fallbackServed: number }>> }).flows
    expect(flows.jobInterpret['claude-opus-5-5/medium'].fallbackServed).toBe(1)
    expect(flows.answerDraft['claude-opus-5-5/medium'].fallbackServed).toBe(1)
    expect(lines).toContain(COST('0.0004'))
    expect(lines).toContain(
      "a fallback model served 2 calls: their cost is approximate, priced at the requested model's prices without the attempt the fallback replaced",
    )
  })

  it('writes the results before the export, and keeps them when the export fails', async () => {
    expect(await run([...approved, '--judge'], { inner: answering, cases: [synthetic({ context: undefined })] })).toBe(1)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
    expect(lines).toContain('the judging export failed: Error: no judging context for case syn')
  })

  it('refuses a case that fails in capture, dry or paid, before any call', async () => {
    for (const argv of [['--dry-run'], approved]) {
      lines = []
      expect(await run(argv, { inner: answering, cases: [synthetic(), broken] })).toBe(1)
      expect(lines).toEqual(['capture failed for case broken: Error: the case broke'])
    }
    expect(sent).toBe(0)
    expect(existsSync(out())).toBe(false)
  })

  it('prints a failure carrying control characters and a line break as one line, which cannot forge another', async () => {
    const forging: EvalCase = {
      ...broken,
      run: async () => {
        throw new Error('\u001b[2J\u0007\nwrote /forged/results.json')
      },
    }
    expect(await run(['--dry-run'], { cases: [forging] })).toBe(1)
    expect(lines).toEqual(['capture failed for case broken: Error: ?[2J? wrote /forged/results.json'])
  })

  it('writes a partial result and redacted failure labels when a case fails in the paid run', async () => {
    expect(await run([...approved, '--judge'], { inner: answering, cases: [synthetic(), breaksOnAnswer] })).toBe(1)
    expect(partial()).toMatchObject({ partial: true })
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
    expect(existsSync(join(out(), 'judging'))).toBe(false)
    expect(existsSync(join(out(), 'judging-key.json'))).toBe(false)
    const failed = readFileSync(join(out(), 'failed.json'), 'utf8')
    expect(failed).toContain('[KEY]')
    expect(failed).not.toContain(KEYED)
    expect(lines).toContain('failed: case observer, setting own, run 1: Error: the observer broke on [KEY]')
    expect(lines.filter((line) => line.includes(KEYED))).toEqual([])
  })

  it('keeps what a run recorded, and calls it no result, when no call was answered', async () => {
    expect(await run(approved)).toBe(1)
    expect(sent).toBe(2)
    expect(partial()).toMatchObject({ partial: true })
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
    expect(lines).toContain('no call was answered: check the key — nothing here is a measurement')
    expect(lines).toContain('invocations recorded: 2, refused: 2')
  })

  it('counts a call answered with a schema miss as answered', async () => {
    const missing: StructuredCall = async () => {
      sent++
      return modelAnswer({ nope: 1 }, { usage: usage(7) })
    }
    expect(await run(approved, { inner: missing })).toBe(0)
    expect(sent).toBe(2 * 2)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
    expect(lines.filter((line) => line.startsWith('no call was answered'))).toEqual([])
  })

  it('stops sending at the approved figure, and calls the run no result', async () => {
    // $8.00004 a call at Opus's prices.
    const heavy: StructuredCall = async () => {
      sent++
      return modelAnswer({ word: 'ok' }, { usage: { input: 10, output: 400_000, cacheRead: 0, cacheWrite: 0 } })
    }
    const three = synthetic({
      plan: [{ flow: 'jobInterpret', count: 3 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        for (let k = 0; k < 3; k++) await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
      },
    })
    expect(await run(['--approve', '10', '--runs', '1', '--out', 'evals/out/run'], { inner: heavy, cases: [three] })).toBe(1)
    expect(sent).toBe(2)
    expect(partial()).toMatchObject({ partial: true })
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
    expect(lines).toContain(
      'stopped at the approved figure: $16.0001 reported by the provider plus $0.0000 assumed, of the approved $10.00; 1 calls were not sent',
    )
    expect(lines).toContain(COST('16.0001'))
  })

  it('stops a case that makes more invocations than its plan prices', async () => {
    const extra = synthetic({
      id: 'extra',
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        const answer = await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
        if (answer !== undefined) await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
      },
    })
    expect(await run(approved, { inner: answering, cases: [extra] })).toBe(1)
    expect(sent).toBe(2)
    expect(lines).toContain(
      'failed: case extra, setting own, run 1: Error: case extra made more jobInterpret invocations than its plan prices',
    )
    expect(readFileSync(join(out(), 'failed.json'), 'utf8')).toContain('made more jobInterpret invocations than its plan prices')
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
  })

  it('runs only the cases the capture priced, even when a skipped case’s input appears before the paid run', async () => {
    const late = join(root, 'late.txt')
    const appears = synthetic({
      id: 'appears',
      requires: [pathToFileURL(late)],
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
      },
    })
    // The file appears with the first paid call, after the capture skipped the case.
    const creating: StructuredCall = async (options) => {
      writeFileSync(late, 'fictional')
      return answering(options)
    }
    expect(await run(approved, { inner: creating, cases: [synthetic(), appears] })).toBe(0)
    expect(sent).toBe(2)
    expect(JSON.parse(readFileSync(join(out(), 'results.json'), 'utf8'))).toMatchObject({ cases: ['syn'], skipped: ['appears'] })
  })

  it('sends nothing more once a case goes over its plan, even when the case swallows the throw', async () => {
    // Invokes once in capture, as its plan prices; once answered, ten more times, catching what is thrown.
    const swallowing = synthetic({
      id: 'swallowing',
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        if ((await ctx.invoke({ flow: 'jobInterpret' }, sayWord)) === undefined) return
        for (let k = 0; k < 10; k++) {
          try {
            await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
          } catch {
            // swallowed
          }
        }
      },
    })
    expect(await run(approved, { inner: answering, cases: [swallowing] })).toBe(1)
    expect(sent).toBe(2)
    expect(partial()).toMatchObject({ partial: true })
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
    expect(lines).toContain('case swallowing made more jobInterpret invocations than its plan prices: no further call was sent')
  })

  it('fails no case when a per-invocation line cannot be printed, and says so once at the end', async () => {
    // A closed pipe, for the per-invocation lines only.
    const print = (line: string) => {
      if (/^syn \w+ claude-opus-5-5\/medium run 1: /.test(line)) throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
      lines.push(line)
    }
    expect(await run(approved, { inner: answering, print })).toBe(0)
    expect(sent).toBe(2)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
    expect(lines.filter((line) => line.startsWith('failed:'))).toEqual([])
    expect(lines.filter((line) => line.includes('could not be printed'))).toEqual(['2 per-invocation lines could not be printed'])
  })

  it('prints the results when their file cannot be written after the run', async () => {
    // Something takes the results file's name while the run is under way.
    const taking: StructuredCall = async (options) => {
      mkdirSync(join(out(), 'results.json'), { recursive: true })
      return answering(options)
    }
    expect(await run(approved, { inner: taking })).toBe(1)
    const at = lines.findIndex((line) => line.startsWith(`${join(out(), 'results.json')} could not be written (`))
    expect(at).toBeGreaterThan(-1)
    expect(JSON.parse(lines[at + 1])).toMatchObject({ schema: 1, runs: 1, cases: ['syn'] })
    expect(lines.filter((line) => line.includes(SENTINEL))).toEqual([])
  })
})

describe('runCommand: a sweep scoped by --flows', () => {
  /** `synthetic`'s jobInterpret, at its own Opus medium, then answerDraft, the one flow named, at Opus medium, high and xhigh. */
  const sweep = ['--flows', 'answerDraft', '--settings', 'opus/medium,opus/high,opus/xhigh']
  const flowsIn = (dir = out()) =>
    (JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')) as { flows: Record<string, Record<string, { invocations: number }>> }).flows

  it('prices the step it does not name at its own setting, once per setting swept', async () => {
    expect(await run(['--dry-run', ...sweep, '--runs', '1'])).toBe(0)
    const table = lines[0]
    expect(table).toMatch(/^jobInterpret +claude-opus-5-5\/medium +3 /m)
    expect(table).not.toMatch(/^jobInterpret +claude-opus-5-5\/x?high /m)
    for (const effort of ['medium', 'high', 'xhigh']) expect(table).toMatch(new RegExp(`^answerDraft +claude-opus-5-5/${effort} +1 `, 'm'))
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --settings opus\/medium,opus\/high,opus\/xhigh --runs 1 --flows answerDraft$/)
  })

  it('runs three passes within the plan, the step it does not name at the same own setting in each, and records the named flow alone', async () => {
    expect(await run([...sweep, ...approved], { inner: answering })).toBe(0)
    expect(sent).toBe(6)
    const flows = flowsIn()
    expect(Object.keys(flows)).toEqual(['answerDraft'])
    expect(Object.entries(flows.answerDraft).map(([setting, m]) => [setting, m.invocations])).toEqual([
      ['claude-opus-5-5/medium', 1],
      ['claude-opus-5-5/high', 1],
      ['claude-opus-5-5/xhigh', 1],
    ])
    expect(lines.filter((line) => line.startsWith('syn '))).toEqual([
      'syn jobInterpret claude-opus-5-5/medium run 1: initial, 0.0 s (own setting, not recorded)',
      'syn answerDraft claude-opus-5-5/medium run 1: initial, 0.0 s',
      'syn jobInterpret claude-opus-5-5/medium run 1: initial, 0.0 s (own setting, not recorded)',
      'syn answerDraft claude-opus-5-5/high run 1: initial, 0.0 s',
      'syn jobInterpret claude-opus-5-5/medium run 1: initial, 0.0 s (own setting, not recorded)',
      'syn answerDraft claude-opus-5-5/xhigh run 1: initial, 0.0 s',
    ])
    // What was paid for, every step included.
    expect(lines).toContain('invocations recorded: 6, refused: 0')
    expect(lines).toContain('tokens: 60 input, 42 output, 0 cache read, 0 cache write')
  })

  it('stops when a step it does not name makes more invocations than its plan within one pass, and sends nothing more', async () => {
    // Plans one jobInterpret, as capture makes it; once answered, it invokes jobInterpret a second time.
    const repeats = synthetic({
      judged: [],
      run: async (ctx) => {
        if ((await ctx.invoke({ flow: 'jobInterpret' }, sayWord)) !== undefined) await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
        await ctx.invoke({ flow: 'answerDraft' }, sayWord)
      },
    })
    expect(await run([...sweep, ...approved], { inner: answering, cases: [repeats] })).toBe(1)
    expect(sent).toBe(2)
    expect(lines).toContain(
      'failed: case syn, setting claude-opus-5-5/medium, run 1: Error: case syn made more jobInterpret invocations than its plan prices',
    )
    expect(lines).toContain('case syn made more jobInterpret invocations than its plan prices: no further call was sent')
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
  })

  it('still records every flow of its cases in an own-setting run filtered by --flows', async () => {
    expect(await run(['--flows', 'answerDraft', ...approved], { inner: answering })).toBe(0)
    expect(Object.keys(flowsIn())).toEqual(['jobInterpret', 'answerDraft'])
    expect(lines.filter((line) => line.includes('not recorded'))).toEqual([])
  })

  it('exports a read invocation’s answers apart from the judges’, from a partial run too, and refuses a used reading directory first', async () => {
    const read: EvalCase = {
      ...synthetic(),
      id: 'read',
      judged: [],
      context: undefined,
      run: async (ctx) => {
        await ctx.invoke({ flow: 'jobInterpret', read: true }, sayWord)
        await ctx.invoke({ flow: 'answerDraft' }, sayWord)
      },
    }
    expect(await run([...approved, '--judge'], { inner: answering, cases: [read] })).toBe(0)
    expect(lines).toContain('--judge: no judged flow ran in this scope, so there is no judging export')
    expect(existsSync(join(out(), 'judging'))).toBe(false)
    const reading = readdirSync(join(out(), 'reading'))
    expect(reading).toHaveLength(1)
    expect(reading[0]).toMatch(/^item-[0-9a-f]{8}\.json$/)
    const item = JSON.parse(readFileSync(join(out(), 'reading', reading[0]), 'utf8')) as { caseId: string; output: unknown }
    expect(item).toMatchObject({ caseId: 'read', output: { answers: [{ role: 'initial', answer: { word: SENTINEL } }], value: { word: SENTINEL } } })
    const key = JSON.parse(readFileSync(join(out(), 'reading-key.json'), 'utf8')) as Record<string, { flow: string }>
    expect(Object.values(key).map((k) => k.flow)).toEqual(['jobInterpret'])
    expect(lines.filter((line) => line.includes(SENTINEL))).toEqual([])

    // A run that fails still leaves its answers to read; the judges get nothing from it.
    const failsOnAnswer: EvalCase = {
      id: 'fails',
      requires: [],
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      run: async (ctx) => {
        if ((await ctx.invoke({ flow: 'jobInterpret' }, sayWord)) !== undefined) throw new Error('the case broke')
      },
    }
    expect(await run([...paid, '--out', 'evals/out/partial', '--judge'], { inner: answering, cases: [read, failsOnAnswer] })).toBe(1)
    expect(readdirSync(join(out('partial'), 'reading'))).toHaveLength(1)
    expect(existsSync(join(out('partial'), 'judging'))).toBe(false)

    // A reading key already there is refused before any call.
    mkdirSync(join(out('taken')), { recursive: true })
    writeFileSync(join(out('taken'), 'reading-key.json'), '{}')
    const before = sent
    expect(await run([...paid, '--out', 'evals/out/taken', '--judge'], { inner: answering, cases: [read] })).toBe(1)
    expect(lines.at(-1)).toBe('the judging key file already exists')
    expect(sent).toBe(before)
  })

  it('exports only the named flows’ outputs for judging, and says so when it names no judged flow', async () => {
    const bothJudged = synthetic({
      judged: ['jobInterpret', 'answerDraft'],
      run: async (ctx) => {
        await ctx.invoke({ flow: 'jobInterpret', judge: true }, sayWord)
        await ctx.invoke({ flow: 'answerDraft', judge: true }, sayWord)
      },
    })
    // A random that moves on (a fixed-seed LCG), so the export can draw more than one id.
    let seed = 7
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647
    expect(await run([...sweep, ...approved, '--judge'], { inner: answering, cases: [bothJudged], random })).toBe(0)
    const key = JSON.parse(readFileSync(join(out(), 'judging-key.json'), 'utf8')) as Record<string, { flow: string; setting: string }>
    expect(Object.values(key).map((k) => `${k.flow} ${k.setting}`).sort()).toEqual([
      'answerDraft claude-opus-5-5/high',
      'answerDraft claude-opus-5-5/medium',
      'answerDraft claude-opus-5-5/xhigh',
    ])
    expect(readdirSync(join(out(), 'judging')).filter((file) => file.startsWith('item-'))).toHaveLength(3)

    lines = []
    expect(await run(['--flows', 'jobInterpret', '--settings', 'opus/medium', ...paid, '--out', 'evals/out/none', '--judge'], { inner: answering })).toBe(0)
    expect(lines).toContain('--judge: no judged flow ran in this scope, so there is no judging export')
    expect(existsSync(join(out('none'), 'judging'))).toBe(false)
  })

  it('cannot become a baseline: refused by the case it leaves out, or by the flows it records no row for', async () => {
    const other = synthetic({
      id: 'other',
      plan: [{ flow: 'formParse', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        await ctx.invoke({ flow: 'formParse' }, sayWord)
      },
    })
    const files: string[] = []
    for (const [name, hour] of [['a', '10'], ['b', '11']]) {
      const now = () => new Date(`2026-11-19T${hour}:00:00Z`)
      expect(await run([...sweep, '--approve', '100', '--runs', '1', '--out', `evals/out/${name}`], { inner: answering, now, cases: [synthetic(), other] })).toBe(0)
      files.push(join(out(name), 'results.json'))
    }
    const [a, b] = files
    lines = []
    expect(await run(['--write-baseline', a, b], { cases: [synthetic(), other] })).toBe(1)
    expect(lines).toEqual([`a baseline needs unfiltered runs: ${a} does not cover other`])
    // The same sweep over `synthetic` alone runs every case, and writes these same two files.
    lines = []
    expect(await run(['--write-baseline', a, b], { cases: [synthetic()] })).toBe(1)
    expect(lines).toEqual([
      `${a} records no row for jobInterpret: a run scoped by --flows, or a chain whose first step was refused in every run`,
    ])
    expect(existsSync(join(root, 'evals', 'baseline'))).toBe(false)
  })
})

describe('runCommand: the approved figure is a stop that fails closed', () => {
  /** One unguarded invocation a run, at Opus medium: at 20 runs its dry run's figure to approve is $3.09. */
  const single = synthetic({
    plan: [{ flow: 'jobInterpret', count: 1 }],
    judged: [],
    context: undefined,
    run: async (ctx) => {
      await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
    },
  })
  const twenty = (approve: string, name = 'run') => ['--approve', approve, '--runs', '20', '--out', `evals/out/${name}`]
  /** Answers with `used`, as the model the request asked for unless `model` names another (the refusal fallback). */
  const answeringWith =
    (used: ModelUsage, model?: string): StructuredCall =>
    async (options) => {
      sent++
      return modelAnswer({ word: 'ok' }, { model: model ?? options.setting.model, usage: used })
    }
  /** Exactly $3.09 a call: 154,500 output tokens at Opus's $20 a million. */
  const costing309: ModelUsage = { input: 0, output: 154_500, cacheRead: 0, cacheWrite: 0 }
  /** Three Opus calls at the worst case, the adapter's 64,000 output tokens each: $1.28 a call. */
  const ASSUMED_THREE = ASSUMED('3.8400', 3)

  it('approves $3.09 for twenty runs of the one invocation', async () => {
    expect(await run(['--dry-run', '--runs', '20'], { cases: [single] })).toBe(0)
    expect(lines.at(-1)).toBe('to run exactly this: --approve 3.09 --settings own --runs 20')
  })

  // Each was billed, and the adapter's error keeps none of its usage.
  it.each([
    ['an answer cut off at the output cap', () => new ModelStop('max_tokens')],
    ['an answer that is not JSON', () => new SyntaxError('Unexpected token } in JSON at position 9')],
  ])('charges a call billed and then thrown as %s at the worst case, and stops within the figure', async (_, error) => {
    const throwing: StructuredCall = async () => {
      sent++
      throw error()
    }
    expect(await run(twenty('3.09'), { inner: throwing, cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED_THREE)
  })

  // A refusal the fallback did not rescue: the requested model's attempt, then the fallback's at up to
  // 1.25 times its prices, each up to the worst case. $1.28 × 2.25 = $2.88: the second takes the total past $3.09.
  it('charges a refusal two attempts at the worst case, the fallback’s at its dearer price', async () => {
    const refusing: StructuredCall = async () => {
      sent++
      throw new ModelStop('refusal')
    }
    expect(await run(twenty('3.09'), { inner: refusing, cases: [single] })).toBe(1)
    expect(sent).toBe(2)
    expect(lines).toContain(ASSUMED('5.7600', 2))
  })

  // An answer the fallback served: its usage covers only the fallback's attempt, billed at the
  // fallback's prices. $1.50 reported at Opus 5.5's prices; the stop counts $1.875 for it at 1.25
  // times, and $1.28 for the refused attempt the report leaves out: $3.155, past $3.09.
  it('stops after an answer the refusal fallback served, counting its dearer price and the attempt it hides', async () => {
    const costing150: ModelUsage = { input: 0, output: 75_000, cacheRead: 0, cacheWrite: 0 }
    expect(await run(twenty('3.09'), { inner: answeringWith(costing150, 'claude-opus-4-8'), cases: [single] })).toBe(1)
    expect(sent).toBe(1)
    // The cost reported stays at the requested model's prices; the rest is what the stop assumed.
    expect(lines).toContain(COST('1.5000'))
    expect(lines).toContain(ASSUMED('1.6550', 1))
    expect(lines).toContain(
      'stopped at the approved figure: $1.5000 reported by the provider plus $1.6550 assumed, of the approved $3.09; 19 calls were not sent',
    )
    sent = 0
    lines = []
    // The same answer from the model asked for: $1.50 a call, so a third is sent at $3.00.
    expect(await run(twenty('3.09', 'b'), { inner: answeringWith(costing150), cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines.filter((line) => line.startsWith('plus $'))).toEqual([])
  })

  // An `error` event partway through a stream comes with no HTTP status: generation had begun, and
  // was billed. An HTTP error was refused before any generation, and costs nothing.
  it('charges a stream cut off after generation began one worst case, and an HTTP 529 nothing', async () => {
    const midStream: StructuredCall = async () => {
      sent++
      throw new Anthropic.APIError(
        undefined,
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
        undefined,
        new Headers(),
        'overloaded_error',
      )
    }
    // Each invocation is retried once: $1.28 a call, so the third takes the total past $3.09.
    expect(await run(twenty('3.09'), { inner: midStream, cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED('3.8400', 3))
    sent = 0
    lines = []
    const overloaded: StructuredCall = async () => {
      sent++
      throw Anthropic.APIError.generate(529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, undefined, new Headers())
    }
    // Nothing assumed: every invocation's call and its retry are sent.
    expect(await run(twenty('3.09', 'b'), { inner: overloaded, cases: [single] })).toBe(1)
    expect(sent).toBe(20 * 2)
    expect(lines.filter((line) => line.startsWith('plus $'))).toEqual([])
  })

  // A connection dropped mid-stream reaches the adapter as an `APIConnectionError`, no status and a
  // null type (tests/claude.wire.test.ts), billed for what had been generated; one that failed
  // before any answer is the same error, and counting it too is the safe direction. A stream that
  // failed any other way is a plain `AnthropicError`, with neither.
  it.each([
    ['a connection dropped mid-stream', () => new Anthropic.APIConnectionError({ message: 'Connection error.' })],
    ['a stream that failed any other way', () => new Anthropic.AnthropicError('terminated')],
  ])('charges %s, with no status and no error type, one worst case', async (_, error) => {
    const dropping: StructuredCall = async () => {
      sent++
      throw error()
    }
    // Each invocation is retried once: $1.28 a call, so the third takes the total past $3.09.
    expect(await run(twenty('3.09'), { inner: dropping, cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED('3.8400', 3))
  })

  // The adapter's own refusal, before any request is built: the real call with no key in the environment.
  // It is refused, so each invocation makes one call and none is retried.
  it('charges nothing for a call the adapter refused before sending it', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    const keyless: StructuredCall = async (options) => {
      sent++
      return callClaude(options)
    }
    expect(await run(twenty('3.09'), { inner: keyless, cases: [single] })).toBe(1)
    expect(sent).toBe(20)
    expect(lines.filter((line) => line.startsWith('plus $'))).toEqual([])
  })

  it('charges an answer its usage at its model’s prices, each of the four counts at its own rate', async () => {
    // Opus: 100,000 output at $20, 2,000,000 cache reads at $0.20 and 138,000 cache writes at $5 a million: $3.09.
    const cached = answeringWith({ input: 0, output: 100_000, cacheRead: 2_000_000, cacheWrite: 138_000 })
    expect(await run(twenty('3.09'), { inner: cached, cases: [single] })).toBe(1)
    expect(sent).toBe(1)
    expect(lines).toContain(COST('3.0900'))
    expect(lines.filter((line) => line.startsWith('plus $'))).toEqual([])
  })

  it('charges a Sonnet call at Sonnet’s prices, and its worst case at Sonnet’s', async () => {
    const sonnet = synthetic({
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        await ctx.invoke({ flow: 'jobInterpret' }, sayWordAt({ model: 'claude-sonnet-5-5', effort: 'medium' }))
      },
    })
    // 154,500 output tokens at Sonnet's $10 a million: half the Opus figure.
    expect(await run(twenty('3.09'), { inner: answeringWith(costing309), cases: [sonnet] })).toBe(1)
    expect(sent).toBe(2)
    expect(lines).toContain(COST('3.0900'))
    sent = 0
    lines = []
    // Refusals at Sonnet's worst case for two attempts, $0.64 × 2.25 = $1.44 each: the third takes the
    // total past $3.09, and no fourth is sent.
    const refusing: StructuredCall = async () => {
      sent++
      throw new ModelStop('refusal')
    }
    expect(await run(twenty('3.09', 'b'), { inner: refusing, cases: [sonnet] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED('4.3200', 3))
  })

  it('rethrows the adapter’s own error to the flow unchanged', async () => {
    const thrown: unknown[] = []
    const caught: unknown[] = []
    const catching = synthetic({
      plan: [{ flow: 'jobInterpret', count: 1 }],
      judged: [],
      context: undefined,
      run: async (ctx) => {
        await ctx.invoke({ flow: 'jobInterpret' }, (generate) =>
          sayWord(async (options) => {
            try {
              return await generate(options)
            } catch (error) {
              caught.push(error)
              throw error
            }
          }),
        )
      },
    })
    const refused: StructuredCall = async () => {
      sent++
      const error = new ModelStop('refusal')
      thrown.push(error)
      throw error
    }
    expect(await run(twenty('3.09'), { inner: refused, cases: [catching] })).toBe(1)
    expect(sent).toBe(2)
    expect(thrown).toHaveLength(2)
    expect(caught.filter((error) => thrown.includes(error))).toEqual(thrown)
  })

  it('withholds the next call once the total equals the approved figure, and sends it a cent under', async () => {
    expect(await run(twenty('3.09', 'a'), { inner: answeringWith(costing309), cases: [single] })).toBe(1)
    expect(sent).toBe(1)
    sent = 0
    expect(await run(twenty('3.10', 'b'), { inner: answeringWith(costing309), cases: [single] })).toBe(1)
    expect(sent).toBe(2)
  })

  it('completes a run whose last call passes the approved figure, and says so', async () => {
    expect(await run(['--approve', '0.16', ...approved.slice(2)], { inner: answeringWith(costing309), cases: [single] })).toBe(0)
    expect(sent).toBe(1)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
    expect(lines).toContain('the cost passed the approved $0.16 on the last call: $3.0900')
  })
})

describe('runCommand: a paid run starts only at an interactive terminal, once its figure is typed again there', () => {
  const NOT_A_TERMINAL =
    'a paid run starts only at an interactive terminal, where the approved figure is typed again: stdin or stdout is not one, so nothing was sent'
  const PROMPT = 'type the approved figure, 100.00, and press Enter to send the paid calls; anything else sends none'

  it('refuses a run that is not at an interactive terminal, asking nothing and sending nothing', async () => {
    expect(await run(approved, { inner: answering, confirm: null })).toBe(1)
    expect(lines.at(-1)).toBe(NOT_A_TERMINAL)
    expect(lines).not.toContain(PROMPT)
    expect(sent).toBe(0)
    expect(readdirSync(out())).toEqual([])
  })

  it.each([
    ['another figure', '99.99', 'the figure typed is not 100.00: nothing was sent'],
    ['the figure without its cents', '100', 'the figure typed is not 100.00: nothing was sent'],
    ['the figure with a third decimal', '100.000', 'the figure typed is not 100.00: nothing was sent'],
    ['the figure with a dollar sign', '$100.00', 'the figure typed is not 100.00: nothing was sent'],
    ['an empty line', '', 'the figure typed is not 100.00: nothing was sent'],
    ['nothing: end of input or Ctrl-C', null, 'no figure was typed: nothing was sent'],
  ])('refuses %s, sending nothing', async (_, typed, refusal) => {
    expect(await run(approved, { inner: answering, confirm: typing(typed) })).toBe(1)
    expect(asked).toBe(1)
    expect(lines.slice(-2)).toEqual([PROMPT, refusal])
    expect(sent).toBe(0)
    expect(readdirSync(out())).toEqual([])
  })

  it('sends the paid calls once the figure the prompt shows is typed, spaces around it aside', async () => {
    expect(await run(approved, { inner: answering, confirm: typing(' 100.00 ') })).toBe(0)
    expect(asked).toBe(1)
    expect(sent).toBe(2)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
  })

  it('asks last, once every other check has passed and before any call, on a line printed as every other is', async () => {
    const confirm = async () => {
      asked++
      // The judging check passed and the output directory was made; nothing has been sent.
      expect(existsSync(out())).toBe(true)
      expect(sent).toBe(0)
      expect(lines.at(-1)).toBe(PROMPT)
      return '100.00'
    }
    expect(await run([...approved, '--judge'], { inner: answering, confirm })).toBe(0)
    expect(asked).toBe(1)
    expect(sent).toBe(2)
  })

  it('never asks when an earlier check refuses', async () => {
    mkdirSync(out('used'), { recursive: true })
    writeFileSync(join(out('used'), 'results.json'), '{}')
    const file = put('taken', 'not a directory')
    for (const [argv, over] of [
      [['--runs', '1', '--out', out('a')], {}],
      [['--approve', '0.01', '--runs', '1', '--out', out('b')], {}],
      [approved, { hasKey: false }],
      [[...paid, '--out', out('used')], {}],
      [[...paid, '--judge', '--out', join(root, 'elsewhere')], {}],
      [[...paid, '--out', file], {}],
    ] as [string[], Partial<Parameters<typeof runCommand>[1]>][]) {
      expect(await run(argv, { inner: answering, ...over }), argv.join(' ')).toBe(1)
    }
    expect(asked).toBe(0)
    expect(sent).toBe(0)
  })

  it('never asks in a dry run, a comparison or a baseline, even with a figure given', async () => {
    const a = put('a.json', measured())
    const b = put('b.json', { ...measured(), runAt: '2026-11-19T11:00:00.000Z' })
    for (const argv of [
      ['--dry-run', '--approve', '100'],
      ['--write-baseline', a, b, '--approve', '100'],
      ['--compare', a, '--approve', '100'],
    ]) {
      expect(await run(argv, { inner: answering, cases: jobOnly }), argv[0]).toBe(0)
    }
    expect(asked).toBe(0)
    expect(sent).toBe(0)
  })
})

describe('runCommand: the baseline and the comparison', () => {
  const two = [synthetic(), synthetic({ id: 'syn-two' })]

  const results = (over: Record<string, unknown> = {}, metric: Record<string, unknown> = {}) => ({
    schema: 1,
    model: 'claude',
    runAt: '2026-11-19T12:00:00.000Z',
    runs: 3,
    cases: ['syn'],
    skipped: [],
    flows: { jobInterpret: { 'claude-opus-5-5/medium': { ...metrics, ...metric } } },
    ...over,
  })
  const CLAUDE_BASELINE = () => join(root, 'evals', 'baseline', 'claude.json')

  beforeEach(async () => {
    const a = put('a.json', results({ runAt: '2026-11-19T10:00:00.000Z' }))
    const b = put('b.json', results({ runAt: '2026-11-19T11:00:00.000Z' }))
    expect(await run(['--write-baseline', a, b], { cases: jobOnly })).toBe(0)
    expect(lines).toContain(`wrote ${CLAUDE_BASELINE()}`)
    lines = []
  })

  it('passes a run that meets its baseline', async () => {
    expect(await run(['--compare', put('run.json', results())])).toBe(0)
    expect(lines.at(-1)).toBe('0 fail, 0 missing, 0 new, 8 pass')
  })

  it('fails a run with a worse gated metric', async () => {
    expect(await run(['--compare', put('run.json', results({}, { refusalRate: 1 }))])).toBe(1)
    expect(lines[1]).toMatch(/^fail +jobInterpret claude-opus-5-5\/medium refusalRate: /)
  })

  it('prints the runs row first, then the failing ones', async () => {
    const path = put('run.json', results({ runs: 2 }, { refusalRate: 1 }))
    expect(await run(['--compare', path])).toBe(1)
    expect(lines[1]).toMatch(/^missing +runs: /)
    expect(lines[2]).toMatch(/^fail +jobInterpret claude-opus-5-5\/medium refusalRate: /)
  })

  it('refuses to compare with the Gemini baseline, which is read beside a Claude run’s', async () => {
    const gemini = put('gemini-4-hydrogen.json', {
      schema: 1,
      model: 'gemini-4-hydrogen',
      from: ['2026-12-07T10:00:00.000Z', '2026-12-07T11:00:00.000Z'],
      runs: 3,
      flows: { jobInterpret: { MEDIUM: { value: { ...metrics, tokens: { input: 1000, output: 200, thought: 300 } }, noise: {} } } },
    })
    expect(await run(['--compare', put('run.json', results()), '--baseline', gemini])).toBe(1)
    expect(lines).toEqual([`${gemini}: ${NOT_CLAUDE}`])
  })

  it('fails an unfiltered run that covers less than its baseline', async () => {
    expect(await run(['--compare', put('run.json', results({ runs: 2 }))])).toBe(1)
    expect(lines.at(-1)).toBe('the run covers less than its baseline (see the missing rows): not a pass')
  })

  it('does not count the missing rows against a filtered run, and says so', async () => {
    expect(await run(['--compare', put('run.json', results({ runs: 2 }))], { cases: two })).toBe(0)
    expect(lines.at(-1)).toBe('filtered run (1 of 2 cases): the missing rows are not counted against it')
  })

  it('refuses a results file with a null in a number field, naming the metric', async () => {
    const path = put('run.json', results({}, { tokens: { input: 1000, output: 500, cacheRead: null, cacheWrite: 0 } }))
    expect(await run(['--compare', path])).toBe(1)
    expect(lines).toEqual([expect.stringMatching(/jobInterpret claude-opus-5-5\/medium tokens\.cacheRead: /)])
  })

  it('names the baselines it holds when there is no Claude baseline', async () => {
    rmSync(CLAUDE_BASELINE())
    writeFileSync(join(root, 'evals', 'baseline', 'gemini-4-hydrogen.json'), '{}')
    expect(await run(['--compare', put('run.json', results())])).toBe(1)
    expect(lines).toEqual(['no baseline for claude: pass --baseline <file> (evals/baseline/ holds: gemini-4-hydrogen.json)'])
  })

  it('compares with the baseline it is given', async () => {
    const baseline = join(root, 'kept.json')
    copyFileSync(CLAUDE_BASELINE(), baseline)
    rmSync(CLAUDE_BASELINE())
    expect(await run(['--compare', put('run.json', results()), '--baseline', baseline])).toBe(0)
    expect(lines.at(-1)).toBe('0 fail, 0 missing, 0 new, 8 pass')
  })

  it('refuses a baseline from runs that do not cover the whole registry', async () => {
    const a = put('fa.json', results({ runAt: '2026-11-19T10:00:00.000Z' }))
    const b = put('fb.json', results({ runAt: '2026-11-19T11:00:00.000Z' }))
    expect(await run(['--write-baseline', a, b], { cases: two })).toBe(1)
    expect(lines).toEqual([`a baseline needs unfiltered runs: ${a} does not cover syn-two`])
  })

  it('refuses a baseline from two runs that each cover only part of the registry, naming the file', async () => {
    const a = put('ha.json', results({ runAt: '2026-11-19T10:00:00.000Z', cases: ['syn'] }))
    const b = put('hb.json', results({ runAt: '2026-11-19T11:00:00.000Z', cases: ['syn-two'] }))
    expect(await run(['--write-baseline', a, b], { cases: two })).toBe(1)
    expect(lines).toEqual([`a baseline needs unfiltered runs: ${a} does not cover syn-two`])
    lines = []
    expect(await run(['--write-baseline', b, a], { cases: two })).toBe(1)
    expect(lines).toEqual([`a baseline needs unfiltered runs: ${b} does not cover syn`])
  })

  it('refuses to write the baseline through a symlink', async () => {
    const file = CLAUDE_BASELINE()
    const target = join(root, 'elsewhere.json')
    writeFileSync(target, 'untouched')
    rmSync(file)
    symlinkSync(target, file)
    expect(await run(['--write-baseline', join(root, 'a.json'), join(root, 'b.json')], { cases: jobOnly })).toBe(1)
    expect(lines).toEqual(['the baseline path is a symlink: refusing to write through it'])
    expect(readFileSync(target, 'utf8')).toBe('untouched')
  })

  it('removes every key outside a paid run, and the fallback names in one, before the capture and any call', async () => {
    const order: string[] = []
    const scrubKeys = (which: 'all' | 'fallbacks') => {
      order.push(`scrub ${which}`)
    }
    const inner: StructuredCall = async (options) => {
      order.push('call')
      return answering(options)
    }
    const seen = synthetic({
      run: async (ctx) => {
        order.push('case')
        await synthetic().run(ctx)
      },
    })
    for (const [argv, expected] of [
      [['--dry-run'], ['scrub all', 'case']],
      [['--write-baseline', join(root, 'a.json'), join(root, 'b.json')], ['scrub all']],
      [['--compare', put('run.json', results())], ['scrub all']],
      [approved, ['scrub fallbacks', 'case', 'case', 'call', 'call']],
    ] as const) {
      order.length = 0
      await run([...argv], { scrubKeys, inner, cases: [seen] })
      expect(order, argv[0]).toEqual(expected)
    }
  })

  it('refuses a partial result renamed results.json as a baseline, an estimate or a comparison', async () => {
    expect(await run(approved)).toBe(1)
    mkdirSync(join(root, 'renamed'))
    const renamed = join(root, 'renamed', 'results.json')
    copyFileSync(join(out(), 'results.partial.json'), renamed)
    const refusal = `${renamed}: a partial result is not a measurement`
    for (const argv of [
      ['--write-baseline', renamed, join(root, 'a.json')],
      ['--dry-run', '--estimate-from', renamed],
      ['--compare', renamed],
    ]) {
      lines = []
      expect(await run(argv), argv[0]).toBe(1)
      expect(lines, argv[0]).toEqual([refusal])
    }
  })
})
