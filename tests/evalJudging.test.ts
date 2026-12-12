import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JudgeItem } from '../scripts/eval/runner'
import { blindExport, judgingDirProblem, writeBlindExport, type BlindExport } from '../scripts/eval/judging'

const seeded = (s: number) => () => ((s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)

// Each output is unique and carries none of the words an item must not name.
const sources: JudgeItem[] = (
  [
    ['letter', 'claude-opus-5-5/medium'],
    ['letter', 'claude-opus-5-5/high'],
    ['letter', 'claude-sonnet-5-5/xhigh'],
    ['answer-form', 'claude-opus-5-5/medium'],
    ['answer-form', 'claude-opus-5-5/high'],
    ['answer-form', 'claude-sonnet-5-5/xhigh'],
  ] as const
).map(([caseId, setting], n) => ({
  caseId,
  flow: caseId === 'letter' ? 'coverLetter' : 'answerDraft',
  setting,
  run: (n % 2) + 1,
  // The model that served the answer: here once the refusal fallback.
  model: n === 4 ? 'claude-opus-4-8' : setting.split('/')[0],
  output: { text: `Dear team, draft number ${n}.` },
}))
const contexts = {
  letter: { posting: 'A fictional posting for a florist.' },
  'answer-form': { question: 'Why this shop?' },
  unjudged: { note: 'A case with no items.' },
}
const OUTSIDE = 'the judging export is written only under evals/out/'
const NOT_EMPTY = 'the judging export needs a directory that does not exist yet or is empty'
const KEY_EXISTS = 'the judging key file already exists'
const refused = new Error(OUTSIDE)

describe('blindExport', () => {
  it('names no setting, model or run in an item', () => {
    const exp = blindExport(sources, contexts, seeded(1))
    expect(exp.items).toHaveLength(sources.length)
    for (const item of exp.items) {
      const json = JSON.stringify(item)
      for (const word of ['claude', 'opus', 'sonnet', 'medium', 'high', '"setting"', '"model"', '"run"']) expect(json).not.toContain(word)
    }
  })

  it('keys every id back to where it came from', () => {
    const exp = blindExport(sources, contexts, seeded(2))
    const ids = exp.items.map((i) => i.content.id)
    expect(new Set(ids).size).toBe(sources.length)
    for (const item of exp.items) {
      expect(item.content.id).toMatch(/^[0-9a-f]{8}$/)
      expect(item.file).toBe(`item-${item.content.id}.json`)
    }
    expect(Object.keys(exp.key).sort()).toEqual([...ids].sort())
    const rebuilt = exp.items.map((i) => ({ caseId: i.content.caseId, ...exp.key[i.content.id], output: i.content.output }))
    expect(rebuilt).toHaveLength(sources.length)
    expect(rebuilt).toEqual(expect.arrayContaining(sources))
  })

  it('shuffles', () => {
    const pairs = (exp: BlindExport) => exp.items.map((i) => `${i.content.caseId}/${exp.key[i.content.id].setting}`)
    const once = pairs(blindExport(sources, contexts, seeded(7)))
    expect(once).not.toEqual(sources.map((s) => `${s.caseId}/${s.setting}`))
    expect(pairs(blindExport(sources, contexts, seeded(7)))).toEqual(once)
  })

  it('shuffles by Fisher–Yates exactly', () => {
    // sources[0..2] are A, B, C. Worked by hand from [A, B, C]: i = 2 swaps with j2, then i = 1 with j1.
    const [A, B, C] = sources.slice(0, 3).map((s) => s.setting)
    const orders: [number, number, string[]][] = [
      [0, 0, [B, C, A]],
      [0, 1, [C, B, A]],
      [1, 0, [C, A, B]],
      [1, 1, [A, C, B]],
      [2, 0, [B, A, C]],
      [2, 1, [A, B, C]],
    ]
    for (const [j2, j1, order] of orders) {
      const draws = [(j2 + 0.5) / 3, (j1 + 0.5) / 2, ...[0, 1, 2].flatMap((k) => Array<number>(8).fill(k / 16))]
      const exp = blindExport(sources.slice(0, 3), contexts, () => draws.shift() as number)
      expect(exp.items.map((i) => exp.key[i.content.id].setting), `j2 ${j2}, j1 ${j1}`).toEqual(order)
    }
  })

  it('draws again on a collision, and stops on a random that never gives a new id', () => {
    let calls = 0
    const zerosThenHalf = () => (calls++ < 17 ? 0 : 0.5)
    const ids = blindExport(sources.slice(0, 2), contexts, zerosThenHalf).items.map((i) => i.content.id)
    expect(ids).toContain('00000000')
    expect(new Set(ids).size).toBe(2)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}$/)
    expect(() => blindExport(sources.slice(0, 2), contexts, () => 0)).toThrow(new Error('random gave no unused id in 100 draws'))
  })

  it('refuses a random outside [0, 1) rather than naming a file after it', () => {
    for (const random of [() => NaN, () => 1]) {
      expect(() => blindExport(sources.slice(0, 1), contexts, random)).toThrow(new Error('random must return numbers in [0, 1)'))
    }
  })

  it('refuses a case id that is not a safe file name', () => {
    const escaping = { ...sources[0], caseId: '../../../../baseline/escaped' }
    expect(() => blindExport([escaping], { [escaping.caseId]: contexts.letter }, seeded(5))).toThrow(
      new Error('case id ../../../../baseline/escaped is not a safe file name'),
    )
  })

  it('writes no context, and needs none, for the reading export', () => {
    const exp = blindExport(sources, undefined, seeded(8))
    expect(exp.items).toHaveLength(sources.length)
    expect(exp.contexts).toEqual([])
  })

  it('refuses a case with items but no context', () => {
    expect(() => blindExport(sources, { letter: contexts.letter }, seeded(6))).toThrow(new Error('no judging context for case answer-form'))
  })
})

describe('writeBlindExport', () => {
  let base: string
  let repoRoot: string
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'eval-judging-'))
    repoRoot = join(base, 'repo')
    mkdirSync(join(repoRoot, 'evals/out'), { recursive: true })
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))
  const named = (file: string, output: string) => ({ file, content: { id: '00000000', caseId: 'letter', output } })

  it('writes one context per case', () => {
    const dir = join(repoRoot, 'evals/out/run-a/judging')
    writeBlindExport(dir, blindExport(sources, contexts, seeded(3)), repoRoot)
    const files = readdirSync(dir).filter((f) => f.startsWith('context-')).sort()
    expect(files).toEqual(['context-answer-form.json', 'context-letter.json'])
    expect(JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))).toEqual({ caseId: 'answer-form', input: contexts['answer-form'] })
    expect(JSON.parse(readFileSync(join(dir, files[1]), 'utf8'))).toEqual({ caseId: 'letter', input: contexts.letter })
  })

  it('refuses to write outside evals/out', () => {
    const exp = blindExport(sources, contexts, seeded(4))
    expect(() => writeBlindExport(join(base, 'x'), exp, repoRoot)).toThrow(refused)
    expect(() => writeBlindExport(join(repoRoot, 'evals/baseline'), exp, repoRoot)).toThrow(refused)
    expect(() => writeBlindExport(`${repoRoot}/evals/out/../baseline`, exp, repoRoot)).toThrow(refused)
    expect(() => writeBlindExport(join(repoRoot, 'evals/outside'), exp, repoRoot)).toThrow(refused)
    // evals/out itself is the one directory every run would share.
    expect(() => writeBlindExport(join(repoRoot, 'evals/out'), exp, repoRoot)).toThrow(refused)
    expect(existsSync(join(base, 'x'))).toBe(false)
    expect(existsSync(join(repoRoot, 'evals/baseline'))).toBe(false)
    expect(existsSync(join(repoRoot, 'evals/outside'))).toBe(false)
    expect(readdirSync(join(repoRoot, 'evals/out'))).toEqual([])

    // A symlink under evals/out, or evals/out itself a symlink, pointing out of the tree.
    const elsewhere = join(base, 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(repoRoot, 'evals/out/away'))
    expect(() => writeBlindExport(join(repoRoot, 'evals/out/away/judging'), exp, repoRoot)).toThrow(refused)
    const linkedRoot = join(base, 'linked')
    mkdirSync(join(linkedRoot, 'evals'), { recursive: true })
    symlinkSync(elsewhere, join(linkedRoot, 'evals/out'))
    expect(() => writeBlindExport(join(linkedRoot, 'evals/out/judging'), exp, linkedRoot)).toThrow(refused)
    expect(readdirSync(elsewhere)).toEqual([])

    // Written below evals/out, with the key beside the judging directory, not in it.
    const dir = join(repoRoot, 'evals/out/run-b/judging')
    const written = writeBlindExport(dir, exp, repoRoot)
    const run = join(realpathSync(repoRoot), 'evals/out/run-b')
    expect(written).toEqual({ dir: join(run, 'judging'), keyFile: join(run, 'judging-key.json') })
    expect(readdirSync(run).sort()).toEqual(['judging', 'judging-key.json'])
    expect(readdirSync(dir).sort()).toEqual([...exp.items.map((i) => i.file), ...exp.contexts.map((c) => c.file)].sort())
    expect(JSON.parse(readFileSync(written.keyFile, 'utf8'))).toEqual(exp.key)
    expect(JSON.parse(readFileSync(join(dir, exp.items[0].file), 'utf8'))).toEqual(exp.items[0].content)
  })

  it('refuses a file name that would leave the directory, before it creates anything', () => {
    const dir = join(repoRoot, 'evals/out/run-c/judging')
    mkdirSync(join(repoRoot, 'evals/elsewhere'))
    const outside = join(dir, '../../../elsewhere/item-crafted.json')
    const craftedItem: BlindExport = { items: [named('item-00000000.json', 'a'), named('../../../elsewhere/item-crafted.json', 'b')], contexts: [], key: {} }
    expect(() => writeBlindExport(dir, craftedItem, repoRoot)).toThrow(refused)
    const craftedContext: BlindExport = {
      items: [named('item-00000000.json', 'a')],
      contexts: [{ file: 'context-../x.json', content: { caseId: 'x', input: 'c' } }],
      key: {},
    }
    expect(() => writeBlindExport(dir, craftedContext, repoRoot)).toThrow(refused)
    expect(existsSync(outside)).toBe(false)
    expect(existsSync(join(repoRoot, 'evals/out/run-c'))).toBe(false)
    expect(readdirSync(join(repoRoot, 'evals/out'))).toEqual([])
  })

  it('says before a run whether the export will be accepted, and creates nothing', () => {
    const out = join(repoRoot, 'evals/out')
    expect(judgingDirProblem(join(base, 'x'), repoRoot)).toBe(OUTSIDE)
    expect(judgingDirProblem(out, repoRoot)).toBe(OUTSIDE)
    expect(judgingDirProblem(join(out, 'fresh/judging'), repoRoot)).toBeNull()
    expect(existsSync(join(out, 'fresh'))).toBe(false)
    mkdirSync(join(out, 'empty'))
    expect(judgingDirProblem(join(out, 'empty'), repoRoot)).toBeNull()
    mkdirSync(join(out, 'used'))
    writeFileSync(join(out, 'used/item-00000000.json'), '{}')
    expect(judgingDirProblem(join(out, 'used'), repoRoot)).toBe(NOT_EMPTY)
    writeFileSync(join(out, 'a-file'), '')
    expect(judgingDirProblem(join(out, 'a-file'), repoRoot)).toBe(NOT_EMPTY)
    writeFileSync(join(out, 'keyed-key.json'), '{}')
    expect(judgingDirProblem(join(out, 'keyed'), repoRoot)).toBe(KEY_EXISTS)
    // A link planted where the key would go, even one that points nowhere, cannot take the key.
    symlinkSync(join(base, 'nowhere'), join(out, 'planted-key.json'))
    expect(judgingDirProblem(join(out, 'planted'), repoRoot)).toBe(KEY_EXISTS)
    expect(() => writeBlindExport(join(out, 'planted'), blindExport(sources, contexts, seeded(8)), repoRoot)).toThrow(new Error(KEY_EXISTS))
    expect(existsSync(join(out, 'planted'))).toBe(false)
    expect(existsSync(join(base, 'nowhere'))).toBe(false)
  })

  it('never mixes two exports, and never overwrites a file', () => {
    const dir = join(repoRoot, 'evals/out/run-d/judging')
    writeBlindExport(dir, blindExport(sources, contexts, seeded(9)), repoRoot)
    const before = readdirSync(dir).sort()
    expect(() => writeBlindExport(dir, blindExport(sources, contexts, seeded(10)), repoRoot)).toThrow(new Error(NOT_EMPTY))
    expect(readdirSync(dir).sort()).toEqual(before)

    const twice: BlindExport = { items: [named('item-00000001.json', 'first'), named('item-00000001.json', 'second')], contexts: [], key: {} }
    const other = join(repoRoot, 'evals/out/run-e/judging')
    expect(() => writeBlindExport(other, twice, repoRoot)).toThrow(/EEXIST/)
    expect(JSON.parse(readFileSync(join(other, 'item-00000001.json'), 'utf8')).output).toBe('first')
  })
})
