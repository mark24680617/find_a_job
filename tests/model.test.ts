import Anthropic from '@anthropic-ai/sdk'
import { describe, it, expect, vi, type Mock } from 'vitest'
import { z } from 'genkit'
import { makeCallClaude, ModelStop, NotSent } from '@/ai/claude'
import {
  classifyFailure,
  FlowOutputError,
  generateStructured,
  retryDelayMs,
  type ClaudeSetting,
  type GenerateStructuredOptions,
  type ModelRequest,
  type ModelResponse,
  type Part,
  type StructuredCall,
} from '@/ai/model'

// The model call is injected so nothing here touches the network or needs an API key. What is
// under test is everything around that call: the request it is given, the single retry — with
// the validator's text for a schema miss, unchanged after a pause for a transient failure — and
// the message a failure carries, which never holds provider or model text.

const Schema = z.object({ role: z.string(), years: z.number() })
const valid = { role: 'Backend Engineer', years: 3 }
const setting: ClaudeSetting = { model: 'claude-opus-5-5', effort: 'high' }

const parts: Part[] = [
  { text: 'Tom Candidate, 3 years on payments.' },
  { media: { url: 'data:application/pdf;base64,JVBERi0=', contentType: 'application/pdf' } },
]

const ok = (output: unknown): Promise<ModelResponse> =>
  Promise.resolve({ output, model: 'claude-opus-5-5', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })

const sent = (generate: Mock<StructuredCall>, n: number): ModelRequest => generate.mock.calls[n][0]
const noPause = () => vi.fn(async () => {})

/** An SDK error as the SDK builds it from an HTTP answer: the class for its status, its body. */
const http = (status: number, type: string, message = 'The model said no.') =>
  Anthropic.APIError.generate(status, { type: 'error', error: { type, message } }, undefined, new Headers())

/** An SDK error as the SDK builds it from an `error` event partway through a stream: no status. */
const midStream = (type: string, message = 'Overloaded') =>
  new Anthropic.APIError(undefined, { type: 'error', error: { type, message } }, undefined, new Headers(), type as Anthropic.ErrorType)

describe('generateStructured', () => {
  it('returns the parsed output of a first-try success', async () => {
    const generate = vi.fn<StructuredCall>(() => ok(valid))
    await expect(generateStructured({ parts, schema: Schema, setting }, generate)).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('sends the setting, system, parts and schema it was given', async () => {
    const generate = vi.fn<StructuredCall>(() => ok(valid))
    await generateStructured({ parts, schema: Schema, system: 'You extract job facts.', setting }, generate)
    expect(sent(generate, 0)).toStrictEqual({ system: 'You extract job facts.', parts, schema: Schema, setting })
    expect(sent(generate, 0).schema).toBe(Schema)
  })

  it.each<ClaudeSetting>([
    { model: 'claude-opus-5-5', effort: 'medium' },
    { model: 'claude-opus-5-5', effort: 'xhigh' },
    { model: 'claude-sonnet-5-5', effort: 'high' },
  ])('sends %o as given on both attempts', async (given) => {
    const generate = vi
      .fn<StructuredCall>()
      .mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' }))
      .mockImplementationOnce(() => ok(valid))

    await generateStructured({ parts, schema: Schema, setting: given }, generate)
    expect(generate).toHaveBeenCalledTimes(2)
    for (const n of [0, 1]) expect(sent(generate, n).setting).toStrictEqual(given)
  })

  it('will not take a request that names no setting', () => {
    // @ts-expect-error — there is no default setting: every flow states its own model and effort.
    const opts: GenerateStructuredOptions<z.infer<typeof Schema>> = { parts, schema: Schema }
    expect(opts).not.toHaveProperty('setting')
  })

  it('omits system when the caller gives none', async () => {
    const generate = vi.fn<StructuredCall>(() => ok(valid))
    await generateStructured({ parts, schema: Schema, setting }, generate)
    expect(sent(generate, 0).system).toBeUndefined()
  })

  it('retries once with the validation error appended when the output does not fit', async () => {
    const generate = vi
      .fn<StructuredCall>()
      .mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' }))
      .mockImplementationOnce(() => ok(valid))

    await expect(generateStructured({ parts, schema: Schema, setting }, generate)).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)

    const retryParts = sent(generate, 1).parts
    expect(retryParts.slice(0, parts.length)).toEqual(parts)
    expect(retryParts).toHaveLength(parts.length + 1)
    // The appended part must name the offending field, or the retry teaches the model nothing.
    expect(retryParts[parts.length]).toMatchObject({ text: expect.stringContaining('years') })
  })

  it('retries an answer that is not JSON with the schema advice, and none of the answer’s text', async () => {
    const generate = vi
      .fn<StructuredCall>()
      .mockRejectedValueOnce(new SyntaxError('Unexpected token \'S\', "Sorry, Tom" is not valid JSON'))
      .mockImplementationOnce(() => ok(valid))

    await expect(generateStructured({ parts, schema: Schema, setting }, generate)).resolves.toEqual(valid)
    const advice = sent(generate, 1).parts[parts.length]
    expect(advice).toMatchObject({ text: expect.stringContaining('not valid JSON') })
    expect(advice).not.toMatchObject({ text: expect.stringContaining('Sorry, Tom') })
  })

  it('retries when the response carries no output at all', async () => {
    const generate = vi
      .fn<StructuredCall>()
      .mockImplementationOnce(() => ok(null))
      .mockImplementationOnce(() => ok(valid))

    await expect(generateStructured({ parts, schema: Schema, setting }, generate)).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('throws FlowOutputError after the retry also fails, without a third call', async () => {
    const generate = vi.fn<StructuredCall>(() => ok({ role: 'Backend Engineer' }))
    const promise = generateStructured({ parts, schema: Schema, setting }, generate)

    await expect(promise).rejects.toBeInstanceOf(FlowOutputError)
    await expect(promise).rejects.toThrow(/^generateStructured failed after one retry: years: invalid_type$/)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  // zod's message for an enum miss quotes the value the model sent, and a message can travel as far
  // as a route's 422 body. The model is still told zod's account of it on the retry.
  it('names a schema miss by its paths and zod codes alone, never the value the model sent', async () => {
    const Level = z.object({ level: z.enum(['junior', 'senior']), years: z.number() })
    const generate = vi.fn<StructuredCall>(() => ok({ level: 'Tom Candidate, SSN 000-00-0000', years: 'three' }))
    const err = (await generateStructured({ parts, schema: Level, setting }, generate).catch((e: unknown) => e)) as FlowOutputError
    expect(err.message).toBe('generateStructured failed after one retry: level: invalid_enum_value; years: invalid_type')
    expect(sent(generate, 1).parts.at(-1)).toMatchObject({ text: expect.stringContaining("received 'Tom Candidate, SSN 000-00-0000'") })
  })

  it('names a thrown zod miss by its paths and codes too, and tells the model its messages', async () => {
    const thrown = new z.ZodError([
      { code: 'invalid_enum_value', path: ['level'], message: "Invalid enum value. Expected 'junior', received 'Tom'", received: 'Tom', options: ['junior'] },
    ])
    const generate = vi.fn<StructuredCall>(() => Promise.reject(thrown))
    const err = (await generateStructured({ parts, schema: Schema, setting }, generate).catch((e: unknown) => e)) as FlowOutputError
    expect(err.message).toBe('generateStructured failed after one retry: level: invalid_enum_value')
    expect(sent(generate, 1).parts.at(-1)).toMatchObject({ text: expect.stringContaining("received 'Tom'") })
  })

  it('reports a transport failure as itself, not as a schema mismatch', async () => {
    const boom = new Error('fetch failed')
    const generate = vi.fn<StructuredCall>(() => Promise.reject(boom))
    const promise = generateStructured({ parts, schema: Schema, setting }, generate, noPause())

    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: boom })
    await expect(promise).rejects.toThrow('generateStructured failed after one retry (no response)')
    expect(sent(generate, 1).parts).toEqual(parts)
  })

  it('strips keys the schema does not declare', async () => {
    const generate = vi.fn<StructuredCall>(() => ok({ ...valid, hallucinated: 'nonsense' }))
    await expect(generateStructured({ parts, schema: Schema, setting }, generate)).resolves.toEqual(valid)
  })
})

describe('classifyFailure', () => {
  it.each<[unknown, string]>([
    [new z.ZodError([]), 'schema'],
    [new SyntaxError('Unexpected token'), 'schema'],
    [new ModelStop('max_tokens'), 'schema'],
    [new ModelStop('refusal'), 'refused'],
    [{ status: 400 }, 'refused'],
    [{ status: 403 }, 'refused'],
    [{ status: 404 }, 'refused'],
    // Not every timeout is transient: a 408 is refused, as any 4xx but 429 is.
    [{ status: 408 }, 'refused'],
    [{ status: 429 }, 'transient'],
    [{ status: 500 }, 'transient'],
    [{ status: 529 }, 'transient'],
    [Object.assign(new Error('x'), { name: 'APIConnectionError' }), 'transient'],
    [new Error('reset'), 'transient'],
    ['a string', 'transient'],
    // A call the adapter would not send (no key, media Claude does not read, an open-keyed
    // schema) would not be sent the second time either.
    [new NotSent('ANTHROPIC_API_KEY is not set'), 'refused'],
  ])('classifies %o as %s', (cause, kind) => expect(classifyFailure(cause)).toBe(kind))

  it('classifies the SDK’s own error classes by their fields', () => {
    expect(classifyFailure(Anthropic.APIError.generate(529, { type: 'error', error: { type: 'overloaded_error' } }, 'Overloaded', new Headers()))).toBe('transient')
    expect(classifyFailure(Anthropic.APIError.generate(400, { type: 'error', error: { type: 'invalid_request_error' } }, 'bad', new Headers()))).toBe('refused')
    expect(classifyFailure(new Anthropic.APIConnectionError({ message: 'down' }))).toBe('transient')
    expect(classifyFailure(new Anthropic.APIConnectionTimeoutError())).toBe('transient')
  })

  // An `error` event partway through a stream has no HTTP status: its kind is only in `type`.
  it.each<[string, string]>([
    ['overloaded_error', 'transient'],
    ['api_error', 'transient'],
    ['rate_limit_error', 'transient'],
    // A 504's type over HTTP, where its status makes it transient; mid-stream it is transient too.
    ['timeout_error', 'transient'],
    ['invalid_request_error', 'refused'],
    ['permission_error', 'refused'],
    ['a_type_this_sdk_does_not_know', 'refused'],
  ])('classifies a status-less API error of type %s as %s', (type, kind) => {
    const err = midStream(type)
    expect(err.status).toBeUndefined()
    expect(err.type).toBe(type)
    expect(classifyFailure(err)).toBe(kind)
  })
})

describe('retryDelayMs', () => {
  it('pauses between one and three seconds', () => {
    expect(retryDelayMs(() => 0)).toBe(1000)
    expect(retryDelayMs(() => 0.5)).toBe(2000)
    expect(retryDelayMs(() => 0.99999)).toBe(3000)
  })
})

describe('generateStructured — what is retried, and how', () => {
  const run = (generate: StructuredCall, pause = noPause()) => ({
    pause,
    promise: generateStructured({ parts, schema: Schema, setting }, generate, pause),
  })

  it('a 529 is retried once after a pause with identical parts', async () => {
    const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(http(529, 'overloaded_error')).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(sent(generate, 1).parts).toBe(sent(generate, 0).parts)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('a 429 is retried the same way', async () => {
    const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(http(429, 'rate_limit_error')).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(sent(generate, 1).parts).toEqual(parts)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('a request that never reached the API is retried the same way', async () => {
    const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(new Anthropic.APIConnectionError({ message: 'down' })).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(sent(generate, 1).parts).toEqual(parts)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('does not pause before a schema retry', async () => {
    const generate = vi.fn<StructuredCall>().mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' })).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(sent(generate, 1).parts).toHaveLength(parts.length + 1)
    expect(pause).not.toHaveBeenCalled()
  })

  it('a cut-off answer is retried once with the schema advice, then fails naming the stop', async () => {
    const stop = new ModelStop('max_tokens')
    const generate = vi.fn<StructuredCall>(() => Promise.reject(stop))
    const { pause, promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: stop })
    await expect(promise).rejects.toThrow(/^generateStructured failed after one retry: model stopped: max_tokens$/)
    expect(generate).toHaveBeenCalledTimes(2)
    const retryParts = sent(generate, 1).parts
    expect(retryParts.slice(0, parts.length)).toEqual(parts)
    expect(retryParts[parts.length]).toMatchObject({
      text: expect.stringMatching(/^Your previous response did not fit the required output schema\./),
    })
    expect(pause).not.toHaveBeenCalled()
  })

  it('a cut-off answer that fits on the retry is returned', async () => {
    const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(new ModelStop('max_tokens')).mockImplementationOnce(() => ok(valid))
    await expect(run(generate).promise).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('a refusal is one call and names only the stop reason', async () => {
    const refusal = new ModelStop('refusal')
    const generate = vi.fn<StructuredCall>(() => Promise.reject(refusal))
    const { pause, promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: refusal })
    await expect(promise).rejects.toThrow(/^generateStructured was refused \(refusal\)$/)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(pause).not.toHaveBeenCalled()
  })

  it('a call refused before it was sent is one call, thrown at once, and named not sent, never by its own text', async () => {
    const notSent = new NotSent('unsupported media: image/gif')
    const generate = vi.fn<StructuredCall>(() => Promise.reject(notSent))
    const { pause, promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: notSent })
    await expect(promise).rejects.toThrow(/^generateStructured was refused \(not sent\)$/)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(pause).not.toHaveBeenCalled()
  })

  it.each([
    [400, 'invalid_request_error'],
    [401, 'authentication_error'],
    [403, 'permission_error'],
    [404, 'not_found_error'],
  ])('throws a %i at once, wrapped with the SDK’s error as its cause', async (status, type) => {
    const refused = http(status, type)
    const generate = vi.fn<StructuredCall>(() => Promise.reject(refused))
    const { pause, promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: refused })
    await expect(promise).rejects.toThrow(new RegExp(`^generateStructured was refused \\(HTTP ${status}\\)$`))
    expect(generate).toHaveBeenCalledTimes(1)
    expect(pause).not.toHaveBeenCalled()
  })

  it('names a refused second try by its code', async () => {
    const refused = http(400, 'invalid_request_error')
    const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(http(529, 'overloaded_error')).mockRejectedValueOnce(refused)
    const promise = run(generate).promise
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: refused })
    await expect(promise).rejects.toThrow(/^generateStructured failed after one retry \(HTTP 400\)$/)
  })

  it('two 529s fail naming only the code, with the second error as the cause', async () => {
    const second = http(529, 'overloaded_error')
    const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(http(529, 'overloaded_error')).mockRejectedValueOnce(second)
    const { promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: second })
    await expect(promise).rejects.toThrow(/^generateStructured failed after one retry \(HTTP 529\)$/)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('a connection failure twice fails as no response', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.reject(new Anthropic.APIConnectionError({ message: 'down' })))
    await expect(run(generate).promise).rejects.toThrow(/^generateStructured failed after one retry \(no response\)$/)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('never puts provider text in the message', async () => {
    const leak = Object.assign(new Error('403 {"error":"key sk-ant-api03-SECRET"}'), { status: 403 })
    const generate = vi.fn<StructuredCall>(() => Promise.reject(leak))
    const err = (await run(generate).promise.catch((e: unknown) => e)) as FlowOutputError
    expect(err).toBeInstanceOf(FlowOutputError)
    expect(err.message).toBe('generateStructured was refused (HTTP 403)')
    expect(String(err.message)).not.toContain('sk-ant')
    expect(err.cause).toBe(leak)
  })

  it('never puts the SDK’s error body in the message', async () => {
    const leak = http(403, 'permission_error', 'Key sk-ant-api03-SECRET is disabled for org 1234')
    expect(leak.message).toContain('sk-ant') // the SDK does put the body in its own message
    const err = (await run(vi.fn<StructuredCall>(() => Promise.reject(leak))).promise.catch((e: unknown) => e)) as FlowOutputError
    expect(err.message).toBe('generateStructured was refused (HTTP 403)')
  })

  it('never puts the model’s answer in the message, even when it was not JSON twice', async () => {
    const generate = vi.fn<StructuredCall>(() => Promise.reject(new SyntaxError('Unexpected token \'T\', "Tom Candidate, SSN 000-00-0000" is not valid JSON')))
    const err = (await run(generate).promise.catch((e: unknown) => e)) as FlowOutputError
    expect(err.message).toBe('generateStructured failed after one retry: the answer was not valid JSON')
    expect(err.message).not.toContain('Tom')
  })

  it('waits the production pause before the resend: one call at 999 ms, two at 1,000', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const generate = vi.fn<StructuredCall>().mockRejectedValueOnce(http(529, 'overloaded_error')).mockImplementationOnce(() => ok(valid))
      const promise = generateStructured({ parts, schema: Schema, setting }, generate)
      await vi.advanceTimersByTimeAsync(999)
      expect(generate).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(generate).toHaveBeenCalledTimes(2)
      await expect(promise).resolves.toEqual(valid)
    } finally {
      random.mockRestore()
      vi.useRealTimers()
    }
  })

  it.each([
    ['a schema miss then a 529', () => ok({ role: 'x' }), () => Promise.reject(http(529, 'overloaded_error'))],
    ['a 529 then a schema miss', () => Promise.reject(http(529, 'overloaded_error')), () => ok({ role: 'x' })],
    ['a cut-off then a 529', () => Promise.reject(new ModelStop('max_tokens')), () => Promise.reject(http(529, 'overloaded_error'))],
  ])('never retries twice: %s is a failure', async (_name, first, second) => {
    const generate = vi.fn<StructuredCall>().mockImplementationOnce(first).mockImplementationOnce(second)
    await expect(run(generate).promise).rejects.toBeInstanceOf(FlowOutputError)
    expect(generate).toHaveBeenCalledTimes(2)
  })
})

// The real SDK and adapter with fetch replaced, so the mid-stream error is the one the SDK itself
// builds from an SSE `error` event — the case a status-only classifier would misread.
describe('generateStructured — an error event partway through the stream', () => {
  const usage = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const start = {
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
  }

  /** A `text/event-stream` body carrying `events` as the Messages API frames them. */
  const sse = (events: Record<string, unknown>[]) =>
    new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })

  const answer = (text: string) =>
    sse([
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage },
      { type: 'message_stop' },
    ])

  /** Half an answer, then the `error` event; its message carries text that must not surface. */
  const brokenOff = (type: string) =>
    sse([
      start,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"role":"Back' } },
      { type: 'error', error: { type, message: 'Overloaded for key sk-ant-api03-SECRET' } },
    ])

  /** The adapter over the real SDK, answering each request with the next response in turn. */
  const wired = (...responses: (() => Response)[]) => {
    const bodies: Record<string, unknown>[] = []
    const fetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      const next = responses.shift()
      if (!next) throw new Error('no answer left')
      return next()
    }
    return { bodies, call: makeCallClaude(new Anthropic({ apiKey: 'sk-ant-test', maxRetries: 0, fetch })) }
  }

  it('reaches the caller as a status-less API error whose type names the kind', async () => {
    const { call } = wired(() => brokenOff('overloaded_error'))
    const err = await call({ parts, schema: Schema, setting }).catch((e: unknown) => e)
    expect(err).toMatchObject({ status: undefined, type: 'overloaded_error' })
    expect(classifyFailure(err)).toBe('transient')
  })

  it('is retried once after a pause with the same request, and the retry’s answer returned', async () => {
    const { bodies, call } = wired(() => brokenOff('overloaded_error'), () => answer(JSON.stringify(valid)))
    const pause = noPause()
    await expect(generateStructured({ parts, schema: Schema, setting }, call, pause)).resolves.toEqual(valid)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toEqual(bodies[0])
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('fails twice naming only the error type', async () => {
    const { bodies, call } = wired(() => brokenOff('overloaded_error'), () => brokenOff('api_error'))
    const err = (await generateStructured({ parts, schema: Schema, setting }, call, noPause()).catch((e: unknown) => e)) as FlowOutputError
    expect(err).toBeInstanceOf(FlowOutputError)
    expect(err.message).toBe('generateStructured failed after one retry (api_error)')
    expect(err.message).not.toContain('sk-ant')
    expect(bodies).toHaveLength(2)
  })

  it('a timeout is retried once after a pause, and a second one fails naming only its type', async () => {
    const { bodies, call } = wired(() => brokenOff('timeout_error'), () => brokenOff('timeout_error'))
    const pause = noPause()
    const err = (await generateStructured({ parts, schema: Schema, setting }, call, pause).catch((e: unknown) => e)) as FlowOutputError
    expect(err).toBeInstanceOf(FlowOutputError)
    expect(err.message).toBe('generateStructured failed after one retry (timeout_error)')
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toEqual(bodies[0])
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('a refused type is one call, named by its type', async () => {
    const { bodies, call } = wired(() => brokenOff('invalid_request_error'))
    const err = (await generateStructured({ parts, schema: Schema, setting }, call, noPause()).catch((e: unknown) => e)) as FlowOutputError
    expect(err.message).toBe('generateStructured was refused (invalid_request_error)')
    expect(bodies).toHaveLength(1)
  })

  it('a type this SDK does not know is refused, and never named', async () => {
    const { bodies, call } = wired(() => brokenOff('sk-ant-api03-SECRET_error'))
    const err = (await generateStructured({ parts, schema: Schema, setting }, call, noPause()).catch((e: unknown) => e)) as FlowOutputError
    expect(err.message).toBe('generateStructured was refused (no response)')
    expect(bodies).toHaveLength(1)
  })
})
