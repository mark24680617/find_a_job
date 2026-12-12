import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const read = (file: string) => readFileSync(join(ROOT, file), 'utf8')

describe('evals/ ignore rules and README', () => {
  it('ignores run outputs and tracks the baseline', () => {
    const rules = read('.gitignore')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
    expect(rules).toContain('/evals/out/')
    // The only rule about evals/: `/evals/*`, `evals/**` or `evals/b*` would ignore the baseline too.
    expect(rules.filter((rule) => rule.includes('evals'))).toEqual(['/evals/out/'])
  })

  it('documents the dry run before any paid run', () => {
    const readme = read('evals/README.md')
    for (const text of ['--dry-run', '--approve', 'numbers only', '`xhigh`', '`low` or `max` not an allowed effort']) {
      expect(readme).toContain(text)
    }
    expect(readme.indexOf('--dry-run')).toBeLessThan(readme.indexOf('--approve'))
  })
})
