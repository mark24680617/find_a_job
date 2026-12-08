import { afterEach, describe, it, expect, vi } from 'vitest'
import type { ResearchSource } from '@/lib/types'

// The two write-ups the research cases digest, read the way the app reads them: through its own
// reader, with the network faked at the seams `tests/research.community.test.ts` fakes. A write-up
// the reader would refuse — under its floor — is one the app never digests, so a digest of it
// measures nothing the app does.

const { getJson } = vi.hoisted(() => ({ getJson: vi.fn() }))
vi.mock('@/adapters/http', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/adapters/http')>()), getJson }))
const { redditToken } = vi.hoisted(() => ({ redditToken: vi.fn() }))
vi.mock('@/lib/research/redditAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/research/redditAuth')>()),
  redditToken,
}))

import { readSource } from '@/lib/research/community'
import { CASES } from '../scripts/eval/cases'
import { HN_ITEM_EVAL_FIXTURE, REDDIT_THREAD_FIXTURE, readText } from '../scripts/eval/inputs'

const src = (url: string): ResearchSource => ({
  id: 's1',
  title: 't',
  url,
  host: new URL(url).hostname.replace(/^www\./, ''),
  kind: 'community',
  snippet: '',
  fetched: false,
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the write-ups the research cases digest', () => {
  it('are each one the app’s reader takes, word for word', async () => {
    const process = CASES.find((c) => c.id === 'process')
    const { sources } = process?.context?.() as { sources: { sourceId: string; title: string; text: string }[] }

    redditToken.mockResolvedValue('tok')
    const thread: unknown = JSON.parse(readText(REDDIT_THREAD_FIXTURE))
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => thread })))
    getJson.mockResolvedValue({ status: 200, json: JSON.parse(readText(HN_ITEM_EVAL_FIXTURE)) })
    const reads = [
      await readSource(src('https://www.reddit.com/r/cscareerquestions/comments/abc123/marram_systems_interview')),
      await readSource(src('https://news.ycombinator.com/item?id=39000001')),
    ]

    // `null` is a page under READ_FLOOR (800 characters, src/lib/research/community.ts); the same
    // text back means it was not cut at READ_CAP either, so the digest reads what the app would.
    expect(reads).toEqual(sources.map(({ title, text }) => ({ title, text })))
  })
})
