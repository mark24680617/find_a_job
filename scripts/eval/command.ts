/**
 * The eval command, and the only code in the harness that can spend money. Everything it reaches
 * outside its files — the model call, the clock, the output, the repo root, whether a key is
 * present, the randomness, the terminal — is passed in, so the order of its checks is tested:
 * nothing is sent before every check has passed, and every doubt refuses. Locations it chooses
 * itself resolve against the repo root; files the user names resolve against the working directory.
 */
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { GEMINI_MODEL, classifyFailure, type GenerateCall } from '../../src/ai/genkit'
import {
  approvalProblem,
  approveFigure,
  baselineFileProblem,
  ceilingProblem,
  modelProblem,
  parseArgs,
  redact,
  resultsFileProblem,
  uncoveredCases,
  type EvalArgs,
} from './args'
import { compare, deafMetrics, resultsOf, writeBaseline, type Baseline } from './baseline'
import { CASES } from './cases'
import { DEFAULT_ASSUMPTIONS, PRICED_MODEL, PRICE_PER_M, assumptionsFrom, costUsd, estimate, formatEstimate, plannedFrom } from './estimate'
import { blindExport, judgingDirProblem, writeBlindExport } from './judging'
import type { FlowName, Results } from './metrics'
import { refusingGenerate, usageOf } from './recorder'
import { caseErrorLabel, runCases, type EvalCase } from './runner'

type Say = (line: string) => void

const num = (n: number | null): string => (n === null ? '-' : String(Math.round(n * 1e4) / 1e4))

/** The model's default output cap (docs/notes/deps.md): the most output one call can be billed for. */
const WORST_CASE_OUTPUT_TOKENS = 65_536

/**
 * The provider's own counts for one call, off its response (a resolved call's, or the one Genkit
 * keeps on an empty or blocked answer's error), or null when it gave none to trust: a usage object
 * with a prompt and a total count, every count in it a finite number of at least 0. A total is at
 * least the prompt on any real call, so it is never left out as a count of 0 is. A thought count may
 * be absent, as the API leaves out a count of 0; a candidates count only when the answer is known to
 * be empty, its text `''`, since a non-empty answer is billed candidates. Output is charged as what
 * was billed: the larger of candidates plus thoughts and total less prompt, so a total without its
 * split is still charged, as output.
 */
function reportedUsage(response: unknown): { input: number; output: number; thought: number } | null {
  const { custom } = (response ?? {}) as { custom?: unknown }
  // Genkit's `text` is a getter, and it throws on a message without a content array. Such an answer
  // is not known to be empty, and the throw goes no further: it never takes the place of a resolved
  // call or of the error a call threw.
  let empty = false
  try {
    empty = (response as { text?: unknown } | null | undefined)?.text === ''
  } catch {
    empty = false
  }
  const meta = (custom as { usageMetadata?: unknown } | null | undefined)?.usageMetadata
  if (typeof meta !== 'object' || meta === null) return null
  const { promptTokenCount, candidatesTokenCount, thoughtsTokenCount, totalTokenCount } = meta as Record<string, unknown>
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0
  if (!count(promptTokenCount) || !count(totalTokenCount) || [candidatesTokenCount, thoughtsTokenCount].some((n) => n !== undefined && !count(n))) return null
  if (candidatesTokenCount === undefined && !empty) return null
  const { input, output, thought } = usageOf(custom)
  const billed = Math.max(output + thought, (totalTokenCount as number) - input)
  return { input, output: billed - thought, thought }
}

/** A value as one shell word: single-quoted unless every character is plainly safe. */
const shellWord = (value: string): string => (/^[A-Za-z0-9._/=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`)

/** A file that cannot be read, parsed or checked is named and refused, without a stack. */
function readChecked<T>(path: string, problemOf: (value: unknown) => string | null, say: Say): T | undefined {
  let value: unknown
  try {
    value = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    say(`cannot read ${path}`)
    return undefined
  }
  const problem = problemOf(value)
  if (problem) {
    say(`${path}: ${problem}`)
    return undefined
  }
  return value as T
}

/** `cases`, the registry the command runs and checks coverage against, defaults to `CASES`; `parseArgs` still names `CASES`. */
export async function runCommand(
  argv: string[],
  deps: {
    inner: GenerateCall
    now: () => Date
    print: (line: string) => void
    repoRoot: string
    hasKey: boolean
    random: () => number
    /** Removes the key names the Gemini plugin reads at call time: `'all'` of them, or the two fallbacks to `GEMINI_API_KEY`. */
    scrubKeys: (which: 'all' | 'fallbacks') => void
    /**
     * Reads one line typed at the interactive terminal the run was started at, null on end of input
     * or Ctrl-C; is itself null when stdin or stdout is not a terminal. Only a paid run asks, last.
     */
    confirm: (() => Promise<string | null>) | null
    cases?: EvalCase[]
  },
): Promise<number> {
  // Every control character but a line break, C0, DEL and C1, prints as `?`: nothing printed can rewrite the terminal.
  const say: Say = (line) => deps.print(redact(line).replace(/(?!\n)\p{Cc}/gu, '?'))
  const registry = deps.cases ?? CASES
  const args = parseArgs(argv, deps.now())
  if ('error' in args) {
    say(args.error)
    return 1
  }
  // Before the capture: outside a paid run no call is meant, so there is no key to send one with,
  // and a paid one is paid with the project's key alone.
  deps.scrubKeys(args.mode === 'run' ? 'fallbacks' : 'all')
  if (args.mode === 'write-baseline') return writeBaselineFrom(args.baselineFrom as [string, string], registry, deps.repoRoot, say)
  if (args.mode === 'compare') return compareWith(args, registry, deps.repoRoot, say)

  const stale = modelProblem(GEMINI_MODEL, PRICED_MODEL)
  if (stale) {
    say(stale)
    return 1
  }
  let assumptions = DEFAULT_ASSUMPTIONS
  if (args.estimateFrom !== undefined) {
    const measured = readChecked<Results>(args.estimateFrom, resultsFileProblem, say)
    if (!measured) return 1
    if (measured.model !== GEMINI_MODEL) {
      say(`--estimate-from was measured on ${measured.model}, and the app now calls ${GEMINI_MODEL}: its token counts do not transfer`)
      return 1
    }
    assumptions = assumptionsFrom(measured)
  }

  // Computed once: the paid run runs exactly the cases, levels and runs the estimate priced.
  const { cases: only, flows } = args
  const cases = registry.filter(
    (c) => (only === 'all' || only.includes(c.id)) && (flows === 'all' || c.plan.some((p) => flows.includes(p.flow))),
  )
  // Explicit levels with `--flows` sweep the named flows alone: every other step of their cases runs
  // at its own level, priced, paid for and bounded as any step, but neither recorded nor exported.
  const swept = flows !== 'all' && !args.levels.includes('own') ? flows : undefined
  const kept = (flow: FlowName) => swept === undefined || swept.includes(flow)
  const clock = () => deps.now().getTime()
  // Request sizes depend on neither the level nor the run, so one capture at each flow's own level prices them all.
  const captured = await runCases(cases, { inner: refusingGenerate(), levels: ['own'], runs: 1, model: GEMINI_MODEL, now: clock })
  if (captured.failed.length > 0) {
    // A case that fails here would fail in the paid run, and a plan built without it understates.
    for (const f of captured.failed) say(`capture failed for case ${f.caseId}: ${f.error}`)
    return 1
  }
  const planned = plannedFrom(cases, captured, args.levels, swept)
  if (planned.length === 0) {
    say('nothing to run: no case in scope has an invocation to make')
    return 1
  }
  const priced = estimate(planned, args.runs, assumptions, captured.skipped)
  say(formatEstimate(priced))
  if (args.mode === 'dry-run') {
    const notANumber = ceilingProblem(priced.totalCeilingUsd)
    if (notANumber) {
      say(notANumber)
      return 1
    }
    const scope: [string, string][] = [
      ['--approve', approveFigure(priced.totalCeilingUsd)],
      ['--levels', args.levels.join(',')],
      ['--runs', String(args.runs)],
      ...(flows === 'all' ? [] : [['--flows', flows.join(',')] as [string, string]]),
      ...(only === 'all' ? [] : [['--cases', only.join(',')] as [string, string]]),
      ...(args.estimateFrom === undefined ? [] : [['--estimate-from', args.estimateFrom] as [string, string]]),
    ]
    say(`to run exactly this: ${scope.map(([flag, value]) => `${flag} ${shellWord(value)}`).join(' ')}`)
    return 0
  }

  const unapproved = approvalProblem(priced.totalCeilingUsd, args.approve)
  if (unapproved) {
    say(unapproved)
    return 1
  }
  if (!deps.hasKey) {
    say('no GEMINI_API_KEY in the environment: launch with npx tsx --env-file=.env.local scripts/eval-flows.ts …')
    return 1
  }
  const out = resolve(deps.repoRoot, args.out)
  if (['results.json', 'results.partial.json'].some((file) => existsSync(join(out, file)))) {
    say(`${out} already holds a run's results: choose another --out`)
    return 1
  }
  const judging = join(out, 'judging')
  const reading = join(out, 'reading')
  if (args.judge) {
    let problem: string | null
    try {
      problem = judgingDirProblem(judging, deps.repoRoot) ?? judgingDirProblem(reading, deps.repoRoot)
    } catch (error) {
      problem = caseErrorLabel(error)
    }
    if (problem) {
      say(problem)
      return 1
    }
  }

  // A directory that cannot hold the results is found now, not after the money is spent.
  try {
    mkdirSync(out, { recursive: true })
    accessSync(out, constants.W_OK)
  } catch (error) {
    say(`${out} cannot be used as the output directory: ${caseErrorLabel(error)}`)
    return 1
  }

  // Last, so the figure is never typed into a run another check then refuses. `--approve` is a
  // figure anyone can paste; typing it again takes an interactive terminal, which a person at one
  // has and a pipe does not. Anything that runs the command on a terminal and types into it, as
  // `script` or `expect` can, is not stopped, nor code that passes its own `confirm` (evals/README.md).
  if (deps.confirm === null) {
    say('a paid run starts only at an interactive terminal, where the approved figure is typed again: stdin or stdout is not one, so nothing was sent')
    return 1
  }
  // The approved figure with its cents, as the prompt shows it. The typed line must be that string,
  // spaces around it aside: not another way of writing the same number.
  const figure = (args.approve as number).toFixed(2)
  say(`type the approved figure, ${figure}, and press Enter to send the paid calls; anything else sends none`)
  const typed = await deps.confirm()
  if (typed === null) {
    say('no figure was typed: nothing was sent')
    return 1
  }
  if (typed.trim() !== figure) {
    say(`the figure typed is not ${figure}: nothing was sent`)
    return 1
  }

  // The approval is a stop, not only a check: the estimate's output and thought tokens are guesses.
  // The total is what the provider reported plus the worst case for each call billed without a
  // usable report. Once it is not under the approved figure — a total that is not a number never
  // is — no further call is sent; each is refused as capture mode refuses, so the app's retry
  // policy throws at once and never pauses.
  const approve = args.approve as number
  const withhold = refusingGenerate()
  // The request's input is not sized here: a few cents at most, beside the output's $0.49.
  const worstCase = costUsd({ input: 0, output: WORST_CASE_OUTPUT_TOKENS, thought: 0 })
  let recorded = 0
  let assumedCalls = 0
  let notSent = 0
  let overPlan: string | null = null
  const inner: GenerateCall = async (options) => {
    if (overPlan !== null) return withhold(options)
    if (!(recorded + assumedCalls * worstCase < approve)) {
      notSent++
      return withhold(options)
    }
    let response: Awaited<ReturnType<GenerateCall>>
    try {
      response = await deps.inner(options)
    } catch (error) {
      // Genkit keeps an empty or blocked answer's response on its error; its schema check keeps none.
      const carried = reportedUsage((error as { detail?: { response?: unknown } } | null)?.detail?.response)
      if (carried) recorded += costUsd(carried)
      else if (classifyFailure(error) === 'schema') assumedCalls++
      throw error
    }
    const used = reportedUsage(response)
    if (used) recorded += costUsd(used)
    else assumedCalls++
    return response
  }
  // The approval covers the planned invocations only. A throw here leaves `invoke` and lands in
  // `failed`, unless the case catches it; either way the bound sticks, and no further call is sent.
  const made = new Map<string, number>()
  let unprinted = 0
  const runAt = deps.now().toISOString()
  // Only what the capture priced: a case it skipped stays skipped, even if its input file has appeared since.
  const unpriced = new Set(captured.skipped.map((s) => s.caseId))
  const run = await runCases(cases.filter((c) => !unpriced.has(c.id)), {
    inner,
    levels: args.levels,
    runs: args.runs,
    model: GEMINI_MODEL,
    now: clock,
    swept,
    onInvocation: (i, pass) => {
      // The plan bound first: it is the only thing here allowed to throw, and it throws last. It
      // counts per pass, not per level sent: a step a scoped sweep does not name sends its own level in every pass.
      const key = `${i.caseId} ${pass} ${i.run} ${i.flow}`
      made.set(key, (made.get(key) ?? 0) + 1)
      const planned = cases.find((c) => c.id === i.caseId)?.plan.reduce((t, p) => t + (p.flow === i.flow ? p.count : 0), 0) ?? 0
      const over = (made.get(key) as number) > planned ? `case ${i.caseId} made more ${i.flow} invocations than its plan prices` : null
      overPlan ??= over
      try {
        say(
          `${i.caseId} ${i.flow} ${i.level} run ${i.run}: ${i.calls.map((c) => c.role).join(', ') || 'no call'}, ${i.seconds.toFixed(1)} s${kept(i.flow) ? '' : ' (own level, not recorded)'}`,
        )
      } catch {
        // A closed output (`| head`, a dead `tee`) must not fail a case that was paid for.
        unprinted++
      }
      if (over !== null) throw new Error(over)
    },
  })

  const skipped = [...captured.skipped, ...run.skipped].map((s) => s.caseId)
  const results = resultsOf({
    model: GEMINI_MODEL,
    runAt,
    runs: args.runs,
    cases: cases.map((c) => c.id).filter((id) => !skipped.includes(id)),
    skipped,
    invocations: run.invocations.filter((i) => kept(i.flow)),
  })
  const assumed = assumedCalls * worstCase
  let code = 0
  const written: string[] = []
  const write = (file: string, value: unknown) => {
    const path = join(out, file)
    const text = JSON.stringify(value, null, 2)
    try {
      writeFileSync(path, `${text}\n`, { flag: 'wx' })
      written.push(path)
    } catch (error) {
      // Numbers, ids and labels only, so the log may hold them: what was paid for is not lost.
      say(`${path} could not be written (${caseErrorLabel(error)}); what it holds follows`)
      say(text)
      code = 1
    }
  }
  // A missing, stale or suspended key refuses every call; a response that missed the schema was still an answer.
  const answered = run.invocations.some((i) => i.calls.some((c) => c.outcome === 'ok' || c.outcome === 'schema-miss'))
  if (run.failed.length > 0 || !answered || notSent > 0 || overPlan !== null) {
    write('results.partial.json', { ...results, partial: true })
    if (run.failed.length > 0) {
      write('failed.json', run.failed.map((f) => ({ ...f, error: redact(f.error) })))
      for (const f of run.failed) say(`failed: case ${f.caseId}, level ${f.level}, run ${f.run}: ${f.error}`)
    }
    if (overPlan !== null) say(`${overPlan}: no further call was sent`)
    if (!answered) say('no call was answered: check the key — nothing here is a measurement')
    if (notSent > 0) {
      say(
        `stopped at the approved figure: $${recorded.toFixed(4)} reported by the provider plus $${assumed.toFixed(4)} assumed, of the approved $${approve.toFixed(2)}; ${notSent} calls were not sent`,
      )
    }
    code = 1
  } else {
    // Results first, so a failed export cannot cost them.
    write('results.json', results)
    const judged = run.judged.filter((j) => kept(j.flow))
    if (args.judge && judged.length === 0) {
      say('--judge: no judged flow ran in this scope, so there is no judging export')
    } else if (args.judge) {
      try {
        const judgedCases = cases.filter((c) => judged.some((j) => j.caseId === c.id))
        const contexts = Object.fromEntries(judgedCases.map((c) => [c.id, c.context?.()]))
        const exported = writeBlindExport(judging, blindExport(judged, contexts, deps.random), deps.repoRoot)
        say(`judging export, for the judges: ${exported.dir}`)
        say(`judging key, not for the judges: ${exported.keyFile}`)
      } catch (error) {
        say(`the judging export failed: ${caseErrorLabel(error)}`)
        code = 1
      }
    }
  }
  // A partial run's answers are read too: what is checked there is the text, not a score.
  const read = run.read.filter((r) => kept(r.flow))
  if (args.judge && read.length > 0) {
    try {
      const exported = writeBlindExport(reading, blindExport(read, undefined, deps.random), deps.repoRoot)
      say(`answers to read, to check a counter that is not 0: ${exported.dir}`)
      say(`reading key: ${exported.keyFile}`)
    } catch (error) {
      say(`the reading export failed: ${caseErrorLabel(error)}`)
      code = 1
    }
  }

  const calls = run.invocations.flatMap((i) => i.calls)
  const tokens = (key: 'input' | 'output' | 'thought') => calls.reduce((t, c) => t + c[key], 0)
  say(`invocations recorded: ${run.invocations.length}, refused: ${run.invocations.filter((i) => i.refused !== null).length}`)
  say(`tokens: ${tokens('input')} input, ${tokens('output')} output, ${tokens('thought')} thought`)
  say(`cost: at least $${recorded.toFixed(4)} at $${PRICE_PER_M.input.toFixed(2)} / $${PRICE_PER_M.output.toFixed(2)} per million tokens (a call that throws records no tokens)`)
  if (assumedCalls > 0) say(`plus $${assumed.toFixed(4)} assumed for ${assumedCalls} calls that were billed without a usable usage report`)
  if (notSent === 0 && !(recorded + assumed < approve)) {
    say(`the cost passed the approved $${approve.toFixed(2)} on the last call: $${(recorded + assumed).toFixed(4)}`)
  }
  if (unprinted > 0) say(`${unprinted} per-invocation lines could not be printed`)
  for (const path of written) say(`wrote ${path}`)
  return code
}

function writeBaselineFrom([aPath, bPath]: [string, string], registry: EvalCase[], repoRoot: string, say: Say): number {
  const a = readChecked<Results>(aPath, resultsFileProblem, say)
  if (!a) return 1
  const b = readChecked<Results>(bPath, resultsFileProblem, say)
  if (!b) return 1
  // A baseline that lacks a flow leaves it ungated for good; two halves would average a run with its absence.
  const planned = [...new Set(registry.flatMap((c) => c.plan.map((p) => p.flow)))]
  for (const [path, r] of [[aPath, a], [bPath, b]] as const) {
    const missingCases = uncoveredCases(r.cases, registry.map((c) => c.id))
    if (missingCases.length > 0) {
      say(`a baseline needs unfiltered runs: ${path} does not cover ${missingCases.join(', ')}`)
      return 1
    }
    // A sweep scoped by --flows can run every case and still record only the flows it names.
    const missingFlows = planned.filter((flow) => r.flows[flow] === undefined)
    if (missingFlows.length > 0) {
      say(`${path} records no row for ${missingFlows.join(', ')}: a run scoped by --flows, or a chain whose first step was refused in every run`)
      return 1
    }
  }
  const baseline = writeBaseline(a, b)
  if ('error' in baseline) {
    say(baseline.error)
    return 1
  }
  const file = join(repoRoot, 'evals', 'baseline', `${baseline.model}.json`)
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    say('the baseline path is a symlink: refusing to write through it')
    return 1
  }
  const replaced = existsSync(file)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`)
  say(`${replaced ? 'replaced' : 'wrote'} ${file}`)
  const deaf = deafMetrics(baseline)
  say(
    deaf.length > 0
      ? 'these rates cannot fail at this baseline, their noise reaching the end of their range:'
      : 'every gated rate can fail at this baseline',
  )
  for (const d of deaf) say(`- ${d.flow} ${d.level} ${d.metric}: ${num(d.value)} ± ${num(d.noise)}`)
  return 0
}

function compareWith(args: EvalArgs, registry: EvalCase[], repoRoot: string, say: Say): number {
  const results = readChecked<Results>(args.compareWith as string, resultsFileProblem, say)
  if (!results) return 1
  const dir = join(repoRoot, 'evals', 'baseline')
  const path = args.baseline ?? join(dir, `${results.model}.json`)
  if (args.baseline === undefined && !existsSync(path)) {
    const held = existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith('.json')) : []
    say(`no baseline for ${results.model}: pass --baseline <file> (evals/baseline/ holds: ${held.join(', ') || 'nothing'})`)
    return 1
  }
  const baseline = readChecked<Baseline>(path, baselineFileProblem, say)
  if (!baseline) return 1
  const { pass, rows, missing } = compare(results, baseline)
  say(`comparing ${args.compareWith} (${results.model}, ${results.runs} runs) with ${path} (${baseline.model}, ${baseline.runs} runs)`)
  const verdicts = ['fail', 'missing', 'new', 'pass'] as const
  // The model and runs rows first: they say what kind of comparison this is.
  const kind = rows.filter((r) => r.flow === '' && (r.metric === 'model' || r.metric === 'runs'))
  const rest = rows.filter((r) => !kind.includes(r))
  for (const r of [...kind, ...verdicts.flatMap((verdict) => rest.filter((row) => row.verdict === verdict))]) {
    say(`${r.verdict.padEnd(7)} ${[r.flow, r.level, r.metric].filter(Boolean).join(' ')}: run ${num(r.value)}, baseline ${num(r.baseline)} ± ${num(r.noise)}`)
  }
  say(verdicts.map((verdict) => `${rows.filter((r) => r.verdict === verdict).length} ${verdict}`).join(', '))
  // `missing` counts rows, not gaps, so only whether it is 0 means anything.
  if (missing === 0) return pass ? 0 : 1
  const ids = registry.map((c) => c.id)
  const uncovered = uncoveredCases([...results.cases, ...results.skipped], ids)
  if (uncovered.length === 0) {
    say('the run covers less than its baseline (see the missing rows): not a pass')
    return 1
  }
  say(`filtered run (${ids.length - uncovered.length} of ${ids.length} cases): the missing rows are not counted against it`)
  return pass ? 0 : 1
}
