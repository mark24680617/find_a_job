import { readFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * README's deploy is the only deploy command in the public snapshot (docs/ is left out of it), so
 * between its deploy line and its key lines it has to set every runtime variable the service
 * reads: a deploy without `RESUME_TOOLS_ENABLED` answers 503 on the upload and every resume tool
 * route (final review, docs-4). No key goes on the deploy line, since gcloud records every argument
 * in `~/.config/gcloud/logs`; the keys are set on the running service with its file logging off,
 * as docs/notes/deploy.md does, and `--update-env-vars` keeps them on every later deploy.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const README = readFileSync(join(ROOT, 'README.md'), 'utf8')

/** The `[NAME, value]` of every entry a `--flag "^##^…"` argument carries. */
function flagEntries(flag: string): [string, string][] {
  const match = README.match(new RegExp(`${flag} "\\^##\\^([^"]+)"`))
  if (!match) throw new Error(`README has no ${flag} argument`)
  return match[1].split('##').map((entry) => entry.split('=') as [string, string])
}

/** The names of entries whose value is `${NAME}`, read from `.env.local`; any other value fails. */
const fromEnvFile = (entries: [string, string][]): string[] =>
  entries.map(([key, value]) => {
    expect(value).toBe(`\${${key}}`)
    return key
  })

/** Every ```sh block of the README. */
const shellBlocks = [...README.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1])

const PUBLIC = [
  'NEXT_PUBLIC_FB_API_KEY',
  'NEXT_PUBLIC_FB_AUTH_DOMAIN',
  'NEXT_PUBLIC_FB_PROJECT_ID',
  'NEXT_PUBLIC_FB_APP_ID',
]
const KEYS = ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'TYPESAFE_API_KEY']
const SETTINGS = ['RESUME_TOOLS_ENABLED', 'RESUME_DEPLOYMENT_CEILING']

describe("README's deploy command", () => {
  it('sets every runtime setting from .env.local, the resume ones included, and OTEL_PROPAGATORS=none', () => {
    const entries = flagEntries('--update-env-vars')
    expect(entries.filter(([key]) => key === 'OTEL_PROPAGATORS')).toEqual([['OTEL_PROPAGATORS', 'none']])
    expect(fromEnvFile(entries.filter(([key]) => key !== 'OTEL_PROPAGATORS')).sort()).toEqual([...SETTINGS, ...PUBLIC].sort())
  })

  it('bakes only the NEXT_PUBLIC_* values into the build', () => {
    expect(fromEnvFile(flagEntries('--update-build-env-vars')).sort()).toEqual([...PUBLIC].sort())
  })

  it('puts no key on the deploy line, and never replaces the variables the service already has', () => {
    expect(README).not.toContain('--set-env-vars')
    const deploy = shellBlocks.filter((block) => block.includes('gcloud run deploy'))
    expect(deploy).toHaveLength(1)
    for (const key of KEYS) expect(deploy[0]).not.toContain(key)
  })

  // Cloud Run's default of 300 s is shorter than the slowest Claude chains measured (a retried
  // letter took 350.5 s), so the deploy line sets 600 s, as docs/notes/deploy.md's does.
  it('sets the request timeout to 600 s', () => {
    const deploy = shellBlocks.filter((block) => block.includes('gcloud run deploy'))
    expect(deploy).toHaveLength(1)
    expect(deploy[0].split('\n')).toContain('  --timeout=600 \\')
  })

  it('sets each key on the running service from .env.local, after turning gcloud’s file logging off', () => {
    const keys = shellBlocks.filter((block) => block.includes('gcloud run services update'))
    expect(keys).toHaveLength(1)
    const lines = keys[0].split('\n')
    const loggingOff = lines.indexOf('export CLOUDSDK_CORE_DISABLE_FILE_LOGGING=True')
    expect(loggingOff).toBe(0)
    for (const key of ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) {
      const line = `gcloud run services update find-a-job --region us-west1 --update-env-vars "${key}=\${${key}}" --quiet`
      expect(lines.indexOf(line)).toBeGreaterThan(loggingOff)
    }
  })

  it('never writes a key’s value: every KEY= in the README is KEY=${KEY}', () => {
    for (const key of KEYS) {
      for (const m of README.matchAll(new RegExp(`${key}=(\\S*)`, 'g'))) expect(m[1]).toMatch(new RegExp(`^\\$\\{${key}\\}`))
    }
  })
})

describe("README's deployment ceiling row", () => {
  it('states no dollar bound the metering does not enforce', () => {
    const row = README.split('\n').find((line) => line.startsWith('| `RESUME_DEPLOYMENT_CEILING`'))
    expect(row).toBeDefined()
    expect(row).not.toMatch(/\$\d/)
    expect(row).toMatch(/not dollars/)
  })
})
