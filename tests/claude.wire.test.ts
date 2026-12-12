import Anthropic from '@anthropic-ai/sdk'
import { beforeEach, expect, it } from 'vitest'
import { z } from 'genkit'
import { makeCallClaude, type ModelRequest } from '@/ai/claude'

// The real SDK with its fetch replaced: what goes over the wire and how each answer comes back
// are the SDK's own doing, so these pin the request it sends and the outcomes the adapter maps.
// Nothing here reaches the network, and the key is a fake.

interface Sent {
  url: string
  headers: Headers
  body: Record<string, unknown>
}

let sent: Sent[] = []
let answer: () => Response = () => {
  throw new Error('no answer set')
}

beforeEach(() => {
  sent = []
})

/** A `text/event-stream` body carrying `events` as the Messages API frames them. */
function sse(events: Record<string, unknown>[]): Response {
  const text = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('')
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

type Block = { type: 'text'; text: string } | { type: 'fallback'; from: string; to: string }

/**
 * One streamed answer: its blocks in order — a text block arrives as one delta, a fallback block
 * whole, as the API sends them — then the stop reason and the usage.
 */
function streamed(blocks: Block[], stopReason: string): Response {
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const content = blocks.flatMap<Record<string, unknown>>((b, index) =>
    b.type === 'text'
      ? [
          { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } },
          { type: 'content_block_stop', index },
        ]
      : [
          {
            type: 'content_block_start',
            index,
            content_block: {
              type: 'fallback',
              from: { model: b.from },
              to: { model: b.to },
              trigger: { type: 'refusal', category: 'cyber' },
            },
          },
          { type: 'content_block_stop', index },
        ],
  )
  return sse([
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { ...usage, output_tokens: 1 },
      },
    },
    ...content,
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage },
    { type: 'message_stop' },
  ])
}

const text = (t: string): Block => ({ type: 'text', text: t })

const stub = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  sent.push({
    url: String(input),
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  })
  return answer()
}

const call = makeCallClaude(new Anthropic({ apiKey: 'sk-ant-test', maxRetries: 0, fetch: stub }))

const req = (): ModelRequest => ({
  system: 'SYS',
  parts: [{ text: 'hello' }],
  schema: z.object({ a: z.string() }),
  setting: { model: 'claude-opus-5-5', effort: 'high' },
})

it('streams one beta request and returns the parsed JSON, the serving model and the usage', async () => {
  answer = () => streamed([text('{"a":"ok"}')], 'end_turn')
  const res = await call(req())
  expect(res).toEqual({
    output: { a: 'ok' },
    model: 'claude-opus-5-5',
    usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 },
  })
  expect(sent).toHaveLength(1)
  // The beta is the header: this SDK no longer marks the route with `?beta=true` (its changelog:
  // "stop sending query params hardcoded in endpoint paths").
  expect(sent[0].url).toMatch(/\/v1\/messages$/)
  expect(sent[0].headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01')
  expect(sent[0].body.stream).toBe(true)
  expect(sent[0].body.fallbacks).toEqual([{ model: 'claude-opus-4-8' }])
})

// A mid-stream refusal keeps the refused model's partial text, marks the hop with a fallback
// block, and the fallback model continues that text: the answer is every text block, joined.
it('names the fallback model when it served, and reads the answer across the hop', async () => {
  answer = () =>
    streamed([text('{"a":'), { type: 'fallback', from: 'claude-opus-5-5', to: 'claude-opus-4-8' }, text('"ok"}')], 'end_turn')
  const res = await call(req())
  expect(res.output).toEqual({ a: 'ok' })
  expect(res.model).toBe('claude-opus-4-8')
})

it('throws ModelStop("refusal") on a refused answer', async () => {
  answer = () => streamed([], 'refusal')
  await expect(call(req())).rejects.toMatchObject({
    name: 'ModelStop',
    stopReason: 'refusal',
    message: 'model stopped: refusal',
  })
})

it('throws ModelStop("max_tokens") on a cut-off answer', async () => {
  answer = () => streamed([text('{"a":"o')], 'max_tokens')
  await expect(call(req())).rejects.toMatchObject({
    name: 'ModelStop',
    stopReason: 'max_tokens',
    message: 'model stopped: max_tokens',
  })
})

it('rejects a 529 with status 529 and does not retry it itself', async () => {
  answer = () =>
    new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }), {
      status: 529,
      headers: { 'content-type': 'application/json' },
    })
  await expect(call(req())).rejects.toMatchObject({ status: 529 })
  expect(sent).toHaveLength(1)
})

it('throws a SyntaxError on an answer that is not JSON', async () => {
  answer = () => streamed([text('Sorry, here is some prose.')], 'end_turn')
  await expect(call(req())).rejects.toBeInstanceOf(SyntaxError)
})

// What the eval's spend stop reads (scripts/eval/command.ts): a connection that drops after
// generation began comes back with no HTTP status and no error type to count it by.
it('rejects a stream whose connection drops partway with no status and no error type', async () => {
  answer = () => {
    const whole = streamed([text('{"a":')], 'end_turn')
    let first = true
    // The answer's first event is read whole, and only then does the socket go, as undici reports it.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!first) return controller.error(new TypeError('terminated'))
        first = false
        controller.enqueue(new TextEncoder().encode(`${(await whole.text()).split('\n\n')[0]}\n\n`))
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  const error = (await call(req()).catch((e: unknown) => e)) as { name: unknown; status: unknown; type: unknown }
  expect(error).toBeInstanceOf(Anthropic.APIConnectionError)
  expect(error.status).toBeUndefined()
  expect(typeof error.type).not.toBe('string')
})
