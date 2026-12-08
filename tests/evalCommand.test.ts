import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { GenerateResponse, GenerationBlockedError, GenkitError, z } from 'genkit'
import { generateStructured, type GenerateCall } from '@/ai/genkit'
import { runCommand } from '../scripts/eval/command'
import type { FlowName } from '../scripts/eval/metrics'
import { refusingGenerate } from '../scripts/eval/recorder'
import type { EvalCase } from '../scripts/eval/runner'

const SENTINEL = 'SENTINEL-OUTPUT'
const KEYED = 'AIzaFICTIONAL-not-a-key'
const NEEDS_APPROVAL = 'a paid run needs --approve <usd>: run --dry-run first and approve its ceiling'
const NOT_A_NUMBER = "the estimate's ceiling is not a number: nothing was run"
/** Every name the Gemini plugin takes a key from. */
const KEY_NAMES = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY']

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
/** One structured call at LOW; a retry, should one happen, does not pause. */
const sayWord = (generate: GenerateCall) =>
  generateStructured({ parts: [{ text: 'Say a word.' }], schema: Word, thinkingLevel: 'LOW' }, generate, async () => {})

const usage = (output: number) => ({
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: output, thoughtsTokenCount: 5, totalTokenCount: 15 + output },
})

/** Refuses every call the way capture mode does, so the app's retry policy never pauses. */
const refusing = refusingGenerate()
const refusingInner: GenerateCall = async (options) => {
  sent++
  return refusing(options)
}
const answering: GenerateCall = async () => {
  sent++
  return { output: { word: SENTINEL }, custom: usage(2) }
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
  dropped: {},
  secondsP50: 5,
  secondsP95: 10,
  tokens: { input: 1000, output: 200, thought: 300 },
}

/** A results file measured on the model the app calls. */
const measured = (tokens = metrics.tokens) => ({
  schema: 1,
  model: 'gemini-4-hydrogen',
  runAt: '2026-11-19T10:00:00.000Z',
  runs: 3,
  cases: ['syn'],
  skipped: [],
  flows: { jobInterpret: { LOW: { ...metrics, tokens } } },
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
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --levels own --runs 3 --cases interview-relative$/)
    expect(sent).toBe(0)
  })

  it('prices a dry run and prints the figure to approve, sending nothing', async () => {
    expect(await run(['--dry-run'])).toBe(0)
    expect(lines.join('\n')).toContain('expected: $')
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --levels own --runs 3$/)
    expect(sent).toBe(0)
  })

  it('quotes a value in the --approve line that the shell would split', async () => {
    const path = put('my results.json', measured())
    expect(await run(['--dry-run', '--estimate-from', path])).toBe(0)
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --levels own --runs 3 --estimate-from '.+'$/)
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

  it('refuses more levels than the approved figure priced, and runs as many as it priced', async () => {
    const low = await figureFor(['--levels', 'LOW', '--runs', '1'])
    expect(await run(['--levels', 'LOW,MEDIUM', '--runs', '1', '--approve', low, '--out', out('a')], { inner: answering })).toBe(1)
    expect(lines.at(-1)).toMatch(/^the ceiling \$\d+\.\d\d is over the approved \$/)
    expect(sent).toBe(0)
    const both = await figureFor(['--levels', 'LOW,MEDIUM', '--runs', '1'])
    expect(await run(['--levels', 'LOW,MEDIUM', '--runs', '1', '--approve', both, '--out', out('b')], { inner: answering })).toBe(0)
    expect(sent).toBe(2 * 2)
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
      'no GEMINI_API_KEY in the environment: launch with npx tsx --env-file=.env.local scripts/eval-flows.ts …',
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

  it('refuses an estimate from a run on another model, from a file it cannot read, or holding a negative number', async () => {
    expect(await run(['--dry-run', '--estimate-from', put('other.json', { ...measured(), model: 'gemini-3.8-flash' })])).toBe(1)
    expect(lines).toEqual([
      '--estimate-from was measured on gemini-3.8-flash, and the app now calls gemini-4-hydrogen: its token counts do not transfer',
    ])
    lines = []
    expect(await run(['--dry-run', '--estimate-from', join(root, 'absent.json')])).toBe(1)
    expect(lines).toEqual([`cannot read ${join(root, 'absent.json')}`])
    lines = []
    const negative = put('negative.json', measured({ input: 1000, output: 200, thought: -300 }))
    expect(await run(['--dry-run', '--estimate-from', negative])).toBe(1)
    expect(lines).toEqual([expect.stringMatching(/jobInterpret LOW tokens\.thought: /)])
  })

  it('redacts a key-shaped string from every line it prints', async () => {
    expect(await run(['--cases', KEYED])).toBe(1)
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
    expect(lines.filter((line) => /^syn (jobInterpret|answerDraft) LOW run 1: initial, 0\.0 s$/.test(line))).toHaveLength(2)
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
      'syn jobInterpret LOW run 1: initial, 0.0 s',
      'syn answerDraft LOW run 1: initial, 0.0 s',
      'invocations recorded: 2, refused: 0',
      'tokens: 20 input, 4 output, 10 thought',
      'cost: at least $0.0001 at $1.50 / $7.50 per million tokens (a call that throws records no tokens)',
      `wrote ${join(out(), 'results.json')}`,
    ])
    const level = (guarded: boolean) => ({
      LOW: {
        invocations: 1,
        firstAttemptGuardPass: guarded ? 1 : null,
        correctionRate: guarded ? 0 : null,
        refusalRate: 0,
        refusals: { guard: 0, schema: 0, transport: 0, refused: 0, error: 0 },
        schemaRetryRate: 0,
        transientRetries: 0,
        dropped: {},
        secondsP50: 0,
        secondsP95: 0,
        tokens: { input: 10, output: 2, thought: 5 },
      },
    })
    const results = {
      schema: 1,
      model: 'gemini-4-hydrogen',
      runAt: '2026-11-19T12:34:56.000Z',
      runs: 1,
      cases: ['syn'],
      skipped: [],
      flows: { jobInterpret: level(false), answerDraft: level(true) },
    }
    expect(readFileSync(join(out(), 'results.json'), 'utf8')).toBe(`${JSON.stringify(results, null, 2)}\n`)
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
    expect(lines).toContain('failed: case observer, level own, run 1: Error: the observer broke on [KEY]')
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
    const missing: GenerateCall = async () => {
      sent++
      return { output: { nope: 1 }, custom: usage(2) }
    }
    expect(await run(approved, { inner: missing })).toBe(0)
    expect(sent).toBe(2 * 2)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
    expect(lines.filter((line) => line.startsWith('no call was answered'))).toEqual([])
  })

  it('stops sending at the approved figure, and calls the run no result', async () => {
    const heavy: GenerateCall = async () => {
      sent++
      return { output: { word: 'ok' }, custom: { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1_000_000, totalTokenCount: 1_000_010 } } }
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
      'stopped at the approved figure: $15.0000 reported by the provider plus $0.0000 assumed, of the approved $10.00; 1 calls were not sent',
    )
    expect(lines).toContain('cost: at least $15.0000 at $1.50 / $7.50 per million tokens (a call that throws records no tokens)')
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
      'failed: case extra, level own, run 1: Error: case extra made more jobInterpret invocations than its plan prices',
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
    const creating: GenerateCall = async (options) => {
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
      if (/^syn \w+ LOW run 1: /.test(line)) throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE' })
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
    const taking: GenerateCall = async (options) => {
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
  /** `synthetic`'s jobInterpret, at its own LOW, then answerDraft, the one flow named, at each level. */
  const sweep = ['--flows', 'answerDraft', '--levels', 'LOW,MEDIUM,HIGH']
  const flowsIn = (dir = out()) =>
    (JSON.parse(readFileSync(join(dir, 'results.json'), 'utf8')) as { flows: Record<string, Record<string, { invocations: number }>> }).flows

  it('prices the step it does not name at its own level, once per level swept', async () => {
    expect(await run(['--dry-run', ...sweep, '--runs', '1'])).toBe(0)
    const table = lines[0]
    expect(table).toMatch(/^jobInterpret +LOW +3 /m)
    expect(table).not.toMatch(/^jobInterpret +(MEDIUM|HIGH) /m)
    for (const level of ['LOW', 'MEDIUM', 'HIGH']) expect(table).toMatch(new RegExp(`^answerDraft +${level} +1 `, 'm'))
    expect(lines.at(-1)).toMatch(/^to run exactly this: --approve \d+\.\d\d --levels LOW,MEDIUM,HIGH --runs 1 --flows answerDraft$/)
  })

  it('runs three passes within the plan, the step it does not name at the same own level in each, and records the named flow alone', async () => {
    expect(await run([...sweep, ...approved], { inner: answering })).toBe(0)
    expect(sent).toBe(6)
    const flows = flowsIn()
    expect(Object.keys(flows)).toEqual(['answerDraft'])
    expect(Object.entries(flows.answerDraft).map(([level, m]) => [level, m.invocations])).toEqual([
      ['LOW', 1],
      ['MEDIUM', 1],
      ['HIGH', 1],
    ])
    expect(lines.filter((line) => line.startsWith('syn '))).toEqual([
      'syn jobInterpret LOW run 1: initial, 0.0 s (own level, not recorded)',
      'syn answerDraft LOW run 1: initial, 0.0 s',
      'syn jobInterpret LOW run 1: initial, 0.0 s (own level, not recorded)',
      'syn answerDraft MEDIUM run 1: initial, 0.0 s',
      'syn jobInterpret LOW run 1: initial, 0.0 s (own level, not recorded)',
      'syn answerDraft HIGH run 1: initial, 0.0 s',
    ])
    // What was paid for, every step included.
    expect(lines).toContain('invocations recorded: 6, refused: 0')
    expect(lines).toContain('tokens: 60 input, 12 output, 30 thought')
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
    expect(lines).toContain('failed: case syn, level LOW, run 1: Error: case syn made more jobInterpret invocations than its plan prices')
    expect(lines).toContain('case syn made more jobInterpret invocations than its plan prices: no further call was sent')
    expect(existsSync(join(out(), 'results.json'))).toBe(false)
  })

  it('still records every flow of its cases in an own-level run filtered by --flows', async () => {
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
    const key = JSON.parse(readFileSync(join(out(), 'judging-key.json'), 'utf8')) as Record<string, { flow: string; level: string }>
    expect(Object.values(key).map((k) => `${k.flow} ${k.level}`).sort()).toEqual(['answerDraft HIGH', 'answerDraft LOW', 'answerDraft MEDIUM'])
    expect(readdirSync(join(out(), 'judging')).filter((file) => file.startsWith('item-'))).toHaveLength(3)

    lines = []
    expect(await run(['--flows', 'jobInterpret', '--levels', 'LOW', ...paid, '--out', 'evals/out/none', '--judge'], { inner: answering })).toBe(0)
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
  /** One unguarded invocation a run: at 50 runs its dry run's figure to approve is $1.02. */
  const single = synthetic({
    plan: [{ flow: 'jobInterpret', count: 1 }],
    judged: [],
    context: undefined,
    run: async (ctx) => {
      await ctx.invoke({ flow: 'jobInterpret' }, sayWord)
    },
  })
  const fifty = (approve: string, name = 'run') => ['--approve', approve, '--runs', '50', '--out', `evals/out/${name}`]
  const answeringWith =
    (custom: unknown): GenerateCall =>
    async () => {
      sent++
      return { output: { word: 'ok' }, custom }
    }
  /** A blocked answer, its response, and with it its usage, carried on Genkit's error. */
  const blockedWith =
    (custom: unknown, content: { text: string }[] = []): GenerateCall =>
    async () => {
      sent++
      const response = new GenerateResponse({ finishReason: 'blocked', message: { role: 'model', content }, custom })
      throw new GenerationBlockedError(response, 'Generation blocked.')
    }
  /** Exactly $1.02 a call: 136,000 output tokens at $7.50 a million. */
  const costing102 = { usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 136_000, thoughtsTokenCount: 0, totalTokenCount: 136_000 } }
  /** Three calls at the worst case, 65,536 output tokens each: $0.49152 a call. */
  const ASSUMED_THREE = 'plus $1.4746 assumed for 3 calls that were billed without a usable usage report'

  it.each([
    ['not a number', { usageMetadata: { promptTokenCount: NaN, candidatesTokenCount: 2, thoughtsTokenCount: 5, totalTokenCount: 17 } }],
    ['negative', { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: -1_000_000, thoughtsTokenCount: 5, totalTokenCount: 15 } }],
    ['absent', {}],
    ['a prompt count only', { usageMetadata: { promptTokenCount: 10 } }],
    ['a prompt count and a total only, as in the probe that sent all 50 calls', { usageMetadata: { promptTokenCount: 10, totalTokenCount: 20 } }],
    ['without a candidates count', { usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 5, totalTokenCount: 20 } }],
    ['a total that is not a number', { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, thoughtsTokenCount: 5, totalTokenCount: NaN } }],
    ['a prompt and a candidates count only, its total left out (the review’s row B)', { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1000 } }],
  ])('charges an answered call whose usage is %s at the worst case, and stops within the figure', async (_, custom) => {
    expect(await run(fifty('1.02'), { inner: answeringWith(custom), cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(
      'stopped at the approved figure: $0.0000 reported by the provider plus $1.4746 assumed, of the approved $1.02; 47 calls were not sent',
    )
    expect(lines).toContain(ASSUMED_THREE)
  })

  it('charges a call answered, billed and then rejected for the schema at the worst case, and stops within the figure', async () => {
    // What Genkit's own schema check throws through callGenkit: a GenkitError whose detail holds the validator's errors.
    const rejected: GenerateCall = async () => {
      sent++
      throw new GenkitError({
        status: 'INVALID_ARGUMENT',
        message: 'Schema validation failed.',
        detail: { errors: [{ path: 'word', message: 'must be string' }], schema: {} },
      })
    }
    expect(await run(fifty('1.02'), { inner: rejected, cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED_THREE)
  })

  it('counts the usage a thrown call’s error carries as reported', async () => {
    const blocked: GenerateCall = async () => {
      sent++
      throw new GenerationBlockedError(new GenerateResponse({ finishReason: 'blocked', custom: costing102 }), 'Generation blocked.')
    }
    expect(await run(fifty('1.02'), { inner: blocked, cases: [single] })).toBe(1)
    expect(sent).toBe(1)
    expect(lines).toContain('cost: at least $1.0200 at $1.50 / $7.50 per million tokens (a call that throws records no tokens)')
    expect(lines.filter((line) => line.startsWith('plus $'))).toEqual([])
  })

  // Each bills 136,000 output tokens, $1.02, beside 10 prompt tokens: a total charged whole would show $1.0201.
  it.each([
    ['total less prompt, over candidates plus thoughts', answeringWith({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 1, totalTokenCount: 136_010 } })],
    ['candidates plus thoughts, over total less prompt', answeringWith({ usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 100_000, thoughtsTokenCount: 36_000, totalTokenCount: 20 } })],
    ['total less prompt, on an empty answer with no candidates count', async () => {
      sent++
      return { output: null, text: '', custom: { usageMetadata: { promptTokenCount: 10, totalTokenCount: 136_010 } } }
    }],
    ['total less prompt, on a blocked answer with no candidates count', blockedWith({ usageMetadata: { promptTokenCount: 10, totalTokenCount: 136_010 } })],
  ] as [string, GenerateCall][])('charges a reported call its output as the larger of candidates plus thoughts and total less prompt: %s', async (_, inner) => {
    expect(await run(fifty('1.02'), { inner, cases: [single] })).toBe(1)
    expect(sent).toBe(1)
    expect(lines).toContain('cost: at least $1.0200 at $1.50 / $7.50 per million tokens (a call that throws records no tokens)')
    expect(lines.filter((line) => line.startsWith('plus $'))).toEqual([])
  })

  it('charges a blocked answer that has text but no candidates count at the worst case', async () => {
    const cutShort = blockedWith({ usageMetadata: { promptTokenCount: 10, totalTokenCount: 20 } }, [{ text: '{"word": "o' }])
    expect(await run(fifty('1.02'), { inner: cutShort, cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED_THREE)
  })

  it('charges an empty answer that reports a prompt count only at the worst case (the review’s row I)', async () => {
    const promptOnly: GenerateCall = async () => {
      sent++
      return { output: null, text: '', custom: { usageMetadata: { promptTokenCount: 10 } } }
    }
    expect(await run(fifty('1.02'), { inner: promptOnly, cases: [single] })).toBe(1)
    expect(sent).toBe(3)
    expect(lines).toContain(ASSUMED_THREE)
  })

  describe('a response whose text getter throws, as Genkit’s does on a message without a content array', () => {
    const textThrows = <T extends object>(response: T): T =>
      Object.defineProperty(response, 'text', {
        get() {
          throw new TypeError("Cannot read properties of undefined (reading 'map')")
        },
      })
    /** Every error the flow saw from its generate call, as the wrapper rethrew it. */
    let caught: unknown[]
    /** Every error the provider threw. */
    let thrown: unknown[]
    beforeEach(() => {
      caught = []
      thrown = []
    })
    /** What the flow saw that is neither an error the provider threw nor a call refused unsent (capture, or the stop). */
    const replaced = () => caught.filter((error) => !thrown.includes(error) && (error as Error).message !== 'eval capture')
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
    const resolving =
      (custom: unknown): GenerateCall =>
      async () => {
        sent++
        return textThrows({ output: { word: 'ok' }, custom })
      }
    const blocking =
      (custom: unknown): GenerateCall =>
      async () => {
        sent++
        const error = new GenerationBlockedError(
          textThrows(new GenerateResponse({ finishReason: 'blocked', message: { role: 'model', content: [] }, custom })),
          'Generation blocked.',
        )
        thrown.push(error)
        throw error
      }
    const totalOnly = { usageMetadata: { promptTokenCount: 10, totalTokenCount: 136_010 } }

    it('still charges a resolved answer’s report that has a candidates count', async () => {
      expect(await run(fifty('1.02'), { inner: resolving(costing102), cases: [catching] })).toBe(1)
      expect(sent).toBe(1)
      expect(lines).toContain('cost: at least $1.0200 at $1.50 / $7.50 per million tokens (a call that throws records no tokens)')
      expect(replaced()).toEqual([])
    })

    it('charges a resolved answer’s report without a candidates count at the worst case', async () => {
      expect(await run(fifty('1.02'), { inner: resolving(totalOnly), cases: [catching] })).toBe(1)
      expect(sent).toBe(3)
      expect(lines).toContain(ASSUMED_THREE)
      expect(replaced()).toEqual([])
    })

    it('still charges a blocked answer’s carried report, and rethrows Genkit’s own error unchanged', async () => {
      expect(await run(fifty('1.02'), { inner: blocking(costing102), cases: [catching] })).toBe(1)
      expect(sent).toBe(1)
      expect(lines).toContain('cost: at least $1.0200 at $1.50 / $7.50 per million tokens (a call that throws records no tokens)')
      expect(thrown).toHaveLength(1)
      expect(caught).toContain(thrown[0])
      expect(replaced()).toEqual([])
    })

    it('charges a blocked answer’s carried report without a candidates count at the worst case, its error still a schema miss', async () => {
      expect(await run(fifty('1.02'), { inner: blocking(totalOnly), cases: [catching] })).toBe(1)
      expect(sent).toBe(3)
      expect(lines).toContain(ASSUMED_THREE)
      // Each error reaches the flow as thrown; a schema miss is retried at once, so run 1 sent two calls.
      expect(thrown).toHaveLength(3)
      expect(caught.filter((error) => thrown.includes(error))).toEqual(thrown)
      expect(replaced()).toEqual([])
    })
  })

  it('withholds the next call once the total equals the approved figure, and sends it a cent under', async () => {
    expect(await run(fifty('1.02', 'a'), { inner: answeringWith(costing102), cases: [single] })).toBe(1)
    expect(sent).toBe(1)
    sent = 0
    expect(await run(fifty('1.03', 'b'), { inner: answeringWith(costing102), cases: [single] })).toBe(1)
    expect(sent).toBe(2)
  })

  it('completes a run whose last call passes the approved figure, and says so', async () => {
    expect(await run(['--approve', '0.03', ...approved.slice(2)], { inner: answeringWith(costing102), cases: [single] })).toBe(0)
    expect(sent).toBe(1)
    expect(existsSync(join(out(), 'results.json'))).toBe(true)
    expect(lines).toContain('the cost passed the approved $0.03 on the last call: $1.0200')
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
    model: 'model-a',
    runAt: '2026-11-19T12:00:00.000Z',
    runs: 3,
    cases: ['syn'],
    skipped: [],
    flows: { jobInterpret: { MEDIUM: { ...metrics, ...metric } } },
    ...over,
  })

  beforeEach(async () => {
    const a = put('a.json', results({ runAt: '2026-11-19T10:00:00.000Z' }))
    const b = put('b.json', results({ runAt: '2026-11-19T11:00:00.000Z' }))
    expect(await run(['--write-baseline', a, b], { cases: jobOnly })).toBe(0)
    expect(lines).toContain(`wrote ${join(root, 'evals', 'baseline', 'model-a.json')}`)
    lines = []
  })

  it('passes a run that meets its baseline', async () => {
    expect(await run(['--compare', put('run.json', results())])).toBe(0)
    expect(lines.at(-1)).toBe('0 fail, 0 missing, 0 new, 9 pass')
  })

  it('fails a run with a worse gated metric', async () => {
    expect(await run(['--compare', put('run.json', results({}, { refusalRate: 1 }))])).toBe(1)
    expect(lines[1]).toMatch(/^fail +jobInterpret MEDIUM refusalRate: /)
  })

  it('prints the model and runs rows first, then the failing ones', async () => {
    const baseline = join(root, 'evals', 'baseline', 'model-a.json')
    const path = put('run.json', results({ model: 'model-b', runs: 2 }, { refusalRate: 1 }))
    expect(await run(['--compare', path, '--baseline', baseline])).toBe(1)
    expect(lines[1]).toMatch(/^new +model: /)
    expect(lines[2]).toMatch(/^missing +runs: /)
    expect(lines[3]).toMatch(/^fail +jobInterpret MEDIUM refusalRate: /)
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
    const path = put('run.json', results({}, { tokens: { input: 1000, output: 200, thought: null } }))
    expect(await run(['--compare', path])).toBe(1)
    expect(lines).toEqual([expect.stringMatching(/jobInterpret MEDIUM tokens\.thought: /)])
  })

  it('names the baselines it holds when the run’s model has none', async () => {
    expect(await run(['--compare', put('run.json', results({ model: 'model-b' }))])).toBe(1)
    expect(lines).toEqual(['no baseline for model-b: pass --baseline <file> (evals/baseline/ holds: model-a.json)'])
  })

  it('compares with the baseline it is given', async () => {
    const baseline = join(root, 'evals', 'baseline', 'model-a.json')
    expect(await run(['--compare', put('run.json', results({ model: 'model-b' })), '--baseline', baseline])).toBe(0)
    expect(lines.at(-1)).toBe('0 fail, 0 missing, 1 new, 9 pass')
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
    const file = join(root, 'evals', 'baseline', 'model-a.json')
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
    const inner: GenerateCall = async (options) => {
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
