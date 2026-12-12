/**
 * The flow eval: replays fixed fictional inputs through the app's real flows, scores each with the
 * guards already in its code, and writes numbers-only results (evals/README.md).
 *
 * npx tsx scripts/eval-flows.ts --dry-run
 * env -u ANTHROPIC_API_KEY -u GEMINI_API_KEY -u GOOGLE_API_KEY -u GOOGLE_GENAI_API_KEY npx tsx --env-file=.env.local scripts/eval-flows.ts --approve <usd>
 *
 * The dry run needs no key and sends nothing: it prices the run and prints the figure to approve. A
 * paid run refuses to start without an `--approve` at least as high as its own estimate's ceiling.
 * Then, last before its first call, it prints the approved figure and waits for it to be typed
 * again: only at an interactive terminal (stdin and stdout both terminals; a pipe cannot answer),
 * and only as shown, with its cents. Anything else, an empty line, Ctrl-D or Ctrl-C sends nothing.
 * `--approve` is a figure anyone can paste, and the dry run prints it; typing it again there is
 * meant to leave the launch to a person. It stops a launch from a pipe, a redirect, CI or an
 * agent's ordinary shell tool. It does not stop anything that runs the command on a terminal and
 * types into it (`script`, `expect`, tmux), nor code that calls `runCommand` with its own answer:
 * against an agent that does those, the guard is that the key is out of its reach. Today it is not:
 * the key sits in `.env.local` at the repo root, which an agent working in the repo can read, so
 * that guard is not yet in place; a budget or quota alert on the key's project, set at the
 * provider, is the one control that does not depend on the agent's restraint.
 *
 * `callClaude` reads `ANTHROPIC_API_KEY` from the environment when a call is made; this script only
 * checks that one is present and never copies, prints or passes it. The Gemini plugin's names are
 * scrubbed too, though no flow the eval runs calls Gemini: a paid run removes `GOOGLE_API_KEY` and
 * `GOOGLE_GENAI_API_KEY` from its own environment before its capture, and a dry run, a comparison
 * or a baseline removes all four, so it has no key to send a call with. Node's `--env-file` does
 * not override a variable the shell already exports, so the paid launch line unsets all four first:
 * the key that pays is the one in `.env.local`.
 *
 * Everything printed passes through a mask that writes a key-shaped string, Google's `AIza…` or
 * Anthropic's `sk-ant-…`, as `[KEY]`, Genkit's own logging included: the plugin logs each refused
 * request whole, and a 403 for a suspended key repeats the key. Genkit's errors, and anything written with console.error or console.warn, print
 * as one masked line each; Genkit's other levels print nothing.
 *
 * Outputs stay on this machine. Results and baselines hold numbers, ids and labels only; model
 * outputs are written only to the blind judging export, under the git-ignored evals/out/. A run that
 * is no measurement ends in `results.partial.json`, which can never become a baseline, for one of
 * three causes: no call was answered (check the key); the run stopped at the approved figure; or a
 * case failed or went over its plan, when `failed.json` is beside it (a case that caught the
 * over-plan throw is named in the output instead).
 *
 * No top-level await: tsx compiles this to CJS, where it is a syntax error.
 */
import { writeSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { logger } from 'genkit/logging'
import { callClaude } from '../src/ai/claude'
import { redact } from './eval/args'
import { runCommand } from './eval/command'
import { quietLogger } from './eval/quiet'
import { caseErrorLabel } from './eval/runner'
import { terminalConfirm } from './eval/terminal'

const print = (line: string) => {
  writeSync(1, `${line}\n`)
}

/** The names a key is read from at call time: Claude's, then the Gemini plugin's in its order of preference. */
const KEY_NAMES = {
  all: ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'],
  fallbacks: ['GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'],
}

// Genkit's own logging, and anything else written with console.error or console.warn, goes through the mask too.
const quiet = quietLogger(print)
logger.init(quiet)
console.error = console.warn = quiet.error

runCommand(process.argv.slice(2), {
  inner: callClaude,
  now: () => new Date(),
  print,
  repoRoot: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  hasKey: Boolean(process.env.ANTHROPIC_API_KEY),
  random: Math.random,
  scrubKeys: (which) => {
    for (const name of KEY_NAMES[which]) delete process.env[name]
  },
  confirm: terminalConfirm(process.stdin, process.stdout),
}).then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    print(redact(caseErrorLabel(error)))
    process.exitCode = 1
  },
)
