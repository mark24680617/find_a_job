/**
 * The blind judging export for the heavy flows: each output in a file of its own under a random id,
 * in a shuffled order, beside one file per case holding the fictional input it must be faithful to.
 * No item names the thinking level, model or run that produced it. Only the key maps the ids back,
 * and it is written beside the judging directory (`<dir>-key.json`), not in it: the judges are agents
 * with file tools, so the directory they are handed must hold nothing that could unblind them. This
 * is the one place model outputs are written to disk, and only under the git-ignored `evals/out/`.
 *
 * The same code writes the reading export (`<out>/reading/`, its key `reading-key.json`): the
 * answers kept by `read: true` invocations, with no context, for a person checking a counter. It is
 * a directory of its own, never the judges': an answer that obeyed an injected instruction carries
 * that instruction, and the judges are agents.
 */
import { lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { JudgeItem } from './runner'

export interface BlindExport {
  items: { file: string; content: { id: string; caseId: string; output: unknown } }[]
  contexts: { file: string; content: { caseId: string; input: unknown } }[]
  key: Record<string, { flow: string; level: string; run: number; model: string }>
}

const OUTSIDE = 'the judging export is written only under evals/out/'
const ID_DRAWS = 100

/** `contexts` undefined writes no context files: the reading export has no judges to hold an output to its input. */
export function blindExport(items: JudgeItem[], contexts: Record<string, unknown> | undefined, random: () => number): BlindExport {
  // Fisher–Yates, so the order of the items says nothing about the order they were run in.
  const shuffled = [...items]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const swap = shuffled[i]
    shuffled[i] = shuffled[j]
    shuffled[j] = swap
  }
  const exp: BlindExport = { items: [], contexts: [], key: {} }
  for (const item of shuffled) {
    const id = drawId(random, exp.key)
    exp.items.push({ file: `item-${id}.json`, content: { id, caseId: item.caseId, output: item.output } })
    exp.key[id] = { flow: item.flow, level: item.level, run: item.run, model: item.model }
  }
  for (const caseId of contexts ? new Set(items.map((i) => i.caseId)) : []) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(caseId)) throw new Error(`case id ${caseId} is not a safe file name`)
    if (contexts?.[caseId] === undefined) throw new Error(`no judging context for case ${caseId}`)
    exp.contexts.push({ file: `context-${caseId}.json`, content: { caseId, input: contexts[caseId] } })
  }
  return exp
}

/** Eight lowercase hex digits from `random`, not yet taken; a `random` that keeps repeating itself throws rather than hangs. */
function drawId(random: () => number, taken: BlindExport['key']): string {
  for (let draw = 0; draw < ID_DRAWS; draw++) {
    let id = ''
    for (let digit = 0; digit < 8; digit++) id += Math.floor(random() * 16).toString(16)
    if (!/^[0-9a-f]{8}$/.test(id)) throw new Error('random must return numbers in [0, 1)')
    if (!(id in taken)) return id
  }
  throw new Error(`random gave no unused id in ${ID_DRAWS} draws`)
}

/**
 * Why `writeBlindExport` would refuse `dir`, or `null`; asked before a paid run, so a refusal cannot
 * cost the outputs. `dir` is taken as a real path, against the repo root's real path (macOS: /var →
 * /private/var) plus a literal evals/out, so neither `..` nor a symlink (evals/out itself included)
 * carries the files out. Creates nothing.
 */
export function judgingDirProblem(dir: string, repoRoot: string): string | null {
  const out = join(realpathSync(repoRoot), 'evals', 'out')
  const { target, keyFile } = pathsOf(dir)
  if (!strictlyBelow(out, target)) return OUTSIDE
  const entry = lstatSync(target, { throwIfNoEntry: false })
  if (entry && (!entry.isDirectory() || readdirSync(target).length > 0)) {
    return 'the judging export needs a directory that does not exist yet or is empty'
  }
  if (lstatSync(keyFile, { throwIfNoEntry: false })) return 'the judging key file already exists'
  if (!strictlyBelow(out, realOf(keyFile))) return OUTSIDE
  return null
}

export function writeBlindExport(dir: string, exp: BlindExport, repoRoot: string): { dir: string; keyFile: string } {
  const problem = judgingDirProblem(dir, repoRoot)
  if (problem) throw new Error(problem)
  const files = [...exp.items, ...exp.contexts]
  // Bare names only, checked before anything is created: a `..` or a slash would leave the directory.
  if (files.some(({ file }) => !/^(item|context)-[a-z0-9-]+\.json$/.test(file))) throw new Error(OUTSIDE)
  const { target, keyFile } = pathsOf(dir)
  mkdirSync(target, { recursive: true })
  // `wx`: never overwrite, and never follow a link planted where a file is about to go.
  for (const { file, content } of files) writeFileSync(join(target, file), `${JSON.stringify(content, null, 2)}\n`, { flag: 'wx' })
  writeFileSync(keyFile, `${JSON.stringify(exp.key, null, 2)}\n`, { flag: 'wx' })
  return { dir: target, keyFile }
}

/** The real path `dir` resolves to, and the key file beside it. */
function pathsOf(dir: string): { target: string; keyFile: string } {
  const target = realOf(resolve(dir))
  return { target, keyFile: `${target}-key.json` }
}

function strictlyBelow(root: string, p: string): boolean {
  const rel = relative(root, p)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/**
 * The real path of `p`, or of its nearest existing ancestor with the rest of `p` after it. A dangling
 * link counts as existing, so `realpathSync` throws on it rather than the link being taken at face value.
 */
function realOf(p: string): string {
  return lstatSync(p, { throwIfNoEntry: false }) ? realpathSync(p) : join(realOf(dirname(p)), basename(p))
}
