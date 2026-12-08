import { describe, it, expect, vi, type Mock } from 'vitest'
import { GenkitError, GenerationResponseError, z } from 'genkit'
import { ValidationError } from 'genkit/schema'
import {
  classifyFailure,
  FlowOutputError,
  generateStructured,
  retryDelayMs,
  type GenerateCall,
  type GenerateStructuredOptions,
  type Part,
  type ThinkingLevel,
} from '@/ai/genkit'

// The Genkit call is injected so nothing here touches the network or needs an API key.
// What is under test is everything around that call: request construction, the single
// retry that feeds the validation error back to the model, and the failure mode.

const Schema = z.object({ role: z.string(), years: z.number() })
const valid = { role: 'Backend Engineer', years: 3 }

const parts: Part[] = [
  { text: 'Tom Candidate, 3 years on payments.' },
  { media: { url: 'data:application/pdf;base64,JVBERi0=', contentType: 'application/pdf' } },
]

const ok = (output: unknown) => Promise.resolve({ output })

/** What the helper actually sends — narrower than the GenerateOptions type allows. */
interface SentRequest {
  model: unknown
  system?: string
  prompt: Part[]
  output: { schema: unknown }
  config: { thinkingConfig: { thinkingLevel: ThinkingLevel } }
}
const sent = (generate: Mock<GenerateCall>, n: number) =>
  generate.mock.calls[n][0] as unknown as SentRequest

const URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent'
const http = (code: number, statusText: string, status: string) =>
  new GenkitError({ status: status as GenkitError['status'], message: `Error fetching from ${URL}: [${code} ${statusText}] The model said no.` })
const schemaMiss = () => new ValidationError({ data: { role: 'Backend Engineer' }, errors: [{ path: 'years', message: 'must be number' }], schema: {} })
const noPause = () => vi.fn(async () => {})

describe('generateStructured', () => {
  it('returns the parsed output of a first-try success', async () => {
    const generate = vi.fn<GenerateCall>(() => ok(valid))
    await expect(generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('sends the parts, the schema and the thinking level, and no sampling parameter', async () => {
    const generate = vi.fn<GenerateCall>(() => ok(valid))
    await generateStructured(
      { parts, schema: Schema, system: 'You extract job facts.', thinkingLevel: 'MEDIUM' },
      generate,
    )

    const req = sent(generate, 0)
    expect(req.model).toBeDefined()
    expect(req.system).toBe('You extract job facts.')
    expect(req.prompt).toEqual(parts)
    expect(req.output).toEqual({ schema: Schema })
    expect(req.config).toEqual({ thinkingConfig: { thinkingLevel: 'MEDIUM' } })
  })

  // The level is the only thinking knob sent: a request carrying both a numeric budget and a
  // level is a 400, so a budget must never ride along.
  it.each<ThinkingLevel>(['LOW', 'MEDIUM', 'HIGH'])(
    'sends %s as given on both attempts, and never a thinking budget',
    async (thinkingLevel) => {
      const generate = vi
        .fn<GenerateCall>()
        .mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' }))
        .mockImplementationOnce(() => ok(valid))

      await generateStructured({ parts, schema: Schema, thinkingLevel }, generate)
      expect(generate).toHaveBeenCalledTimes(2)
      for (const n of [0, 1]) {
        expect(sent(generate, n).config.thinkingConfig).toStrictEqual({ thinkingLevel })
      }
    },
  )

  it('will not take a request that names no thinking level', () => {
    // @ts-expect-error — there is no default level: every flow states its own.
    const opts: GenerateStructuredOptions<z.infer<typeof Schema>> = { parts, schema: Schema }
    expect(opts).not.toHaveProperty('thinkingLevel')
  })

  // No sampling parameter is sent, on the first try or the retry: Gemini 4 Hydrogen ignores an
  // in-range temperature, top_p or top_k and answers an out-of-range one with a 400.
  it('sends the thinking level and no sampling parameter, on both attempts', async () => {
    const generate = vi
      .fn<GenerateCall>()
      .mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' }))
      .mockImplementationOnce(() => ok(valid))

    await generateStructured({ parts, schema: Schema, thinkingLevel: 'LOW' }, generate)
    expect(generate).toHaveBeenCalledTimes(2)
    for (const n of [0, 1]) {
      expect(sent(generate, n).config).toStrictEqual({ thinkingConfig: { thinkingLevel: 'LOW' } })
    }
  })

  it('omits system when the caller gives none', async () => {
    const generate = vi.fn<GenerateCall>(() => ok(valid))
    await generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)
    expect(sent(generate, 0).system).toBeUndefined()
  })

  it('retries once with the validation error appended when the output does not fit', async () => {
    const generate = vi
      .fn<GenerateCall>()
      .mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' }))
      .mockImplementationOnce(() => ok(valid))

    await expect(generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)

    const retryPrompt = sent(generate, 1).prompt
    expect(retryPrompt.slice(0, parts.length)).toEqual(parts)
    expect(retryPrompt).toHaveLength(parts.length + 1)
    // The appended part must name the offending field, or the retry teaches the model nothing.
    expect(retryPrompt[parts.length]).toMatchObject({ text: expect.stringContaining('years') })
  })

  it('retries when Genkit itself rejects the output', async () => {
    const generate = vi
      .fn<GenerateCall>()
      .mockRejectedValueOnce(schemaMiss())
      .mockImplementationOnce(() => ok(valid))

    await expect(generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)).resolves.toEqual(valid)
    expect(sent(generate, 1).prompt[parts.length]).toMatchObject({
      text: expect.stringContaining('Schema validation failed'),
    })
  })

  it('retries when the response carries no output at all', async () => {
    const generate = vi
      .fn<GenerateCall>()
      .mockImplementationOnce(() => ok(null))
      .mockImplementationOnce(() => ok(valid))

    await expect(generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('throws FlowOutputError after the retry also fails, without a third call', async () => {
    const generate = vi.fn<GenerateCall>(() => ok({ role: 'Backend Engineer' }))
    const promise = generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)

    await expect(promise).rejects.toBeInstanceOf(FlowOutputError)
    await expect(promise).rejects.toThrow('generateStructured failed after one retry: years: Required')
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('reports a transport failure as itself, not as a schema mismatch', async () => {
    const boom = new Error('502 from the model API')
    const generate = vi.fn<GenerateCall>(() => Promise.reject(boom))
    const promise = generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate, noPause())

    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: boom })
    await expect(promise).rejects.toThrow('generateStructured failed after one retry (no response)')
    expect(sent(generate, 1).prompt).toEqual(parts)
  })

  it('strips keys the schema does not declare', async () => {
    const generate = vi.fn<GenerateCall>(() => ok({ ...valid, hallucinated: 'nonsense' }))
    await expect(generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)).resolves.toEqual(valid)
  })
})

describe('classifyFailure', () => {
  it.each<[unknown, string]>([
    [http(503, 'Service Unavailable', 'UNAVAILABLE'), 'transient'],
    [http(500, 'Internal Server Error', 'INTERNAL'), 'transient'],
    [http(502, 'Bad Gateway', 'UNKNOWN'), 'transient'],
    [http(504, 'Gateway Timeout', 'UNKNOWN'), 'transient'],
    [new Error(`Failed to fetch from ${URL}: fetch failed`), 'transient'],
    [new TypeError('fetch failed'), 'transient'],
    ['socket hang up', 'transient'],
    [http(400, 'Bad Request', 'INVALID_ARGUMENT'), 'refused'],
    [http(401, 'Unauthorized', 'UNKNOWN'), 'refused'],
    [http(403, 'Forbidden', 'UNKNOWN'), 'refused'],
    [http(404, 'Not Found', 'UNKNOWN'), 'refused'],
    [http(429, 'Too Many Requests', 'RESOURCE_EXHAUSTED'), 'refused'],
    [new GenkitError({ status: 'NOT_FOUND', message: 'Model googleai/gemini-0 not found' }), 'refused'],
    [schemaMiss(), 'schema'],
    [new GenerationResponseError({} as never, "Model did not generate a message. Finish reason: 'length': "), 'schema'],
    [new SyntaxError('JSON5: invalid end of input at 1:4'), 'schema'],
    [new SyntaxError('Unexpected end of JSON input'), 'transient'],
  ])('reads %s as %s', (cause, kind) => {
    expect(classifyFailure(cause)).toBe(kind)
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
  const run = (generate: GenerateCall, pause = noPause()) =>
    ({ pause, promise: generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate, pause) })

  it('retries a 503 once with the original parts, after one pause', async () => {
    const generate = vi.fn<GenerateCall>().mockRejectedValueOnce(http(503, 'Service Unavailable', 'UNAVAILABLE')).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(generate).toHaveBeenCalledTimes(2)
    expect(sent(generate, 1).prompt).toEqual(parts)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('retries a request that never reached the API the same way', async () => {
    const generate = vi.fn<GenerateCall>().mockRejectedValueOnce(new Error(`Failed to fetch from ${URL}: fetch failed`)).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(sent(generate, 1).prompt).toEqual(parts)
    expect(pause).toHaveBeenCalledTimes(1)
  })

  it('does not pause before a schema retry', async () => {
    const generate = vi.fn<GenerateCall>().mockImplementationOnce(() => ok({ role: 'Backend Engineer', years: 'three' })).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(sent(generate, 1).prompt).toHaveLength(parts.length + 1)
    expect(pause).not.toHaveBeenCalled()
  })

  it('retries an empty or blocked answer as a schema miss, with the instruction', async () => {
    const generate = vi.fn<GenerateCall>().mockRejectedValueOnce(new GenerationResponseError({} as never, 'Generation blocked.')).mockImplementationOnce(() => ok(valid))
    const { pause, promise } = run(generate)
    await expect(promise).resolves.toEqual(valid)
    expect(sent(generate, 1).prompt).toHaveLength(parts.length + 1)
    expect(pause).not.toHaveBeenCalled()
  })

  it.each([
    [400, 'Bad Request', 'INVALID_ARGUMENT'],
    [403, 'Forbidden', 'UNKNOWN'],
  ])('throws a %i at once, wrapped with the plugin’s error as its cause', async (code, text, status) => {
    const refusal = http(code, text, status)
    const generate = vi.fn<GenerateCall>(() => Promise.reject(refusal))
    const { pause, promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: refusal })
    await expect(promise).rejects.toThrow(new RegExp(`^generateStructured was refused \\(HTTP ${code}\\)$`))
    expect(generate).toHaveBeenCalledTimes(1)
    expect(pause).not.toHaveBeenCalled()
  })

  it('names a refusal Genkit makes itself by its status, and a refused second try by its code', async () => {
    const local = new GenkitError({ status: 'FAILED_PRECONDITION', message: 'Model googleai/gemini-0 is not configured' })
    const first = run(vi.fn<GenerateCall>(() => Promise.reject(local))).promise
    await expect(first).rejects.toMatchObject({ name: 'FlowOutputError', cause: local })
    await expect(first).rejects.toThrow(/^generateStructured was refused \(FAILED_PRECONDITION\)$/)

    const refused = http(400, 'Bad Request', 'INVALID_ARGUMENT')
    const generate = vi.fn<GenerateCall>().mockRejectedValueOnce(http(503, 'Service Unavailable', 'UNAVAILABLE')).mockRejectedValueOnce(refused)
    const second = run(generate).promise
    await expect(second).rejects.toMatchObject({ name: 'FlowOutputError', cause: refused })
    await expect(second).rejects.toThrow(/^generateStructured failed after one retry \(HTTP 400\)$/)
  })

  it('keeps the provider’s text out of the message, and in the cause', async () => {
    const leak = new GenkitError({
      status: 'UNKNOWN',
      message: `Error fetching from ${URL}: [403 Forbidden] Permission denied: Consumer 'api_key:AIzaFICTIONAL-not-a-key' has been suspended. projects/123456789012`,
    })
    const { promise } = run(vi.fn<GenerateCall>(() => Promise.reject(leak)))
    const error = (await promise.catch((e: unknown) => e)) as FlowOutputError
    expect(error.message).toBe('generateStructured was refused (HTTP 403)')
    expect(error.message).not.toContain('AIzaFICTIONAL-not-a-key')
    expect(error.message).not.toContain('projects/123456789012')
    expect(error.cause).toBe(leak)
  })

  it('throws a 429 at once as a FlowOutputError, until the quota plan makes it a QuotaError', async () => {
    const quota = http(429, 'Too Many Requests', 'RESOURCE_EXHAUSTED')
    const generate = vi.fn<GenerateCall>(() => Promise.reject(quota))
    const { promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: quota })
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('gives up after the one retry when the 503 comes back, with the second error as the cause', async () => {
    const second = http(503, 'Service Unavailable', 'UNAVAILABLE')
    const generate = vi.fn<GenerateCall>().mockRejectedValueOnce(http(503, 'Service Unavailable', 'UNAVAILABLE')).mockRejectedValueOnce(second)
    const { promise } = run(generate)
    await expect(promise).rejects.toMatchObject({ name: 'FlowOutputError', cause: second })
    await expect(promise).rejects.toThrow(/^generateStructured failed after one retry \(HTTP 503\)$/)
    expect(generate).toHaveBeenCalledTimes(2)
  })

  it('waits the production pause before the resend: one call at 999 ms, two at 1,000', async () => {
    vi.useFakeTimers()
    const random = vi.spyOn(Math, 'random').mockReturnValue(0)
    try {
      const generate = vi.fn<GenerateCall>().mockRejectedValueOnce(http(503, 'Service Unavailable', 'UNAVAILABLE')).mockImplementationOnce(() => ok(valid))
      const promise = generateStructured({ parts, schema: Schema, thinkingLevel: 'MEDIUM' }, generate)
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
    ['a schema miss then a 503', () => ok({ role: 'x' }), () => Promise.reject(http(503, 'Service Unavailable', 'UNAVAILABLE'))],
    ['a 503 then a schema miss', () => Promise.reject(http(503, 'Service Unavailable', 'UNAVAILABLE')), () => ok({ role: 'x' })],
  ])('never retries twice: %s is a failure', async (_name, first, second) => {
    const generate = vi.fn<GenerateCall>().mockImplementationOnce(first).mockImplementationOnce(second)
    await expect(run(generate).promise).rejects.toBeInstanceOf(FlowOutputError)
    expect(generate).toHaveBeenCalledTimes(2)
  })
})
