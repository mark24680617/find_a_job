import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'genkit'
import type { ModelRequest } from '@/ai/claude'

// The app's client: built only when a call is made, and only from ANTHROPIC_API_KEY, against the
// public host — so an auth token, a profile, a credential chain or ANTHROPIC_BASE_URL in the
// environment cannot stand in for the key — with the SDK's logging, telemetry and webhook key
// settled in code, so ANTHROPIC_LOG, the ANTHROPIC_OPEN_TELEMETRY variables and
// ANTHROPIC_WEBHOOK_SIGNING_KEY are never read; ANTHROPIC_CUSTOM_HEADERS, which the SDK reads
// whatever it is given, refuses the call. The SDK is mocked to see what the
// client is given; the key here is a fake, and the real variables are put back after each test.

const { constructed } = vi.hoisted(() => ({ constructed: [] as unknown[] }))

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    constructor(options: unknown) {
      constructed.push(options)
    }
    beta = {
      messages: {
        stream: () => ({
          finalMessage: async () => ({
            stop_reason: 'end_turn',
            model: 'claude-opus-5-5',
            content: [{ type: 'text', text: '{"a":"ok"}' }],
            usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          }),
        }),
      },
    }
  },
}))

const FAKE_KEY = 'sk-ant-test-fake'
const NAMES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS'] as const
const saved = new Map<string, string | undefined>()

beforeEach(() => {
  for (const name of NAMES) saved.set(name, process.env[name])
  delete process.env.ANTHROPIC_CUSTOM_HEADERS
  constructed.length = 0
  // A fresh copy of the module per test, so a client one test built is not another's.
  vi.resetModules()
})

afterEach(() => {
  for (const name of NAMES) {
    const value = saved.get(name)
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

const req: ModelRequest = {
  parts: [{ text: 'hello' }],
  schema: z.object({ a: z.string() }),
  setting: { model: 'claude-opus-5-5', effort: 'medium' },
}

it('importing the module constructs no client', async () => {
  process.env.ANTHROPIC_API_KEY = FAKE_KEY
  await import('@/ai/claude')
  expect(constructed).toHaveLength(0)
})

it('rejects without a client when ANTHROPIC_API_KEY is unset or empty, as a call not sent', async () => {
  const { callClaude, NotSent } = await import('@/ai/claude')
  delete process.env.ANTHROPIC_API_KEY
  await expect(callClaude(req)).rejects.toThrow(/^ANTHROPIC_API_KEY is not set$/)
  process.env.ANTHROPIC_API_KEY = ''
  await expect(callClaude(req)).rejects.toThrow(/^ANTHROPIC_API_KEY is not set$/)
  await expect(callClaude(req)).rejects.toBeInstanceOf(NotSent)
  expect(constructed).toHaveLength(0)
})

// The SDK merges ANTHROPIC_CUSTOM_HEADERS into every request after the key's own header, whatever
// the client is given, so a line in it could send the call under another key or organization.
it('rejects without a client when ANTHROPIC_CUSTOM_HEADERS is set, never saying what it holds', async () => {
  process.env.ANTHROPIC_API_KEY = FAKE_KEY
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Api-Key: sk-ant-other-org-fake'
  const { callClaude, NotSent } = await import('@/ai/claude')
  await expect(callClaude(req)).rejects.toThrow(/^ANTHROPIC_CUSTOM_HEADERS is set: refused$/)
  await expect(callClaude(req)).rejects.toBeInstanceOf(NotSent)
  expect(constructed).toHaveLength(0)
})

it('builds one client, given exactly the key, the public host, no SDK retries, no logging, no telemetry and no webhook key', async () => {
  process.env.ANTHROPIC_API_KEY = FAKE_KEY
  const { callClaude } = await import('@/ai/claude')
  await expect(callClaude(req)).resolves.toMatchObject({ output: { a: 'ok' } })
  await callClaude(req)
  expect(constructed).toStrictEqual([
    {
      apiKey: FAKE_KEY,
      baseURL: 'https://api.anthropic.com',
      maxRetries: 0,
      logLevel: 'off',
      openTelemetry: false,
      webhookKey: null,
    },
  ])
})
