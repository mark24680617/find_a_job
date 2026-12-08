import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'genkit'
import { generateGrounded, generateStructured } from '@/ai/genkit'

// The other genkit tests stop at the GenerateCall seam. This one lets the plugin build the
// request, with fetch stubbed so nothing goes out, and pins what reaches Gemini: the thinking
// level, the schema, the search tool, and no sampling parameter or thinking budget. The plugin
// forwards config verbatim, and Google says its next models will reject either of those with a 400.

/** The two fields of the request body this file reads. */
interface SentBody {
  generationConfig: Record<string, unknown>
  tools?: unknown
}

/** Answers every request with one candidate carrying `text`, and records each body sent. */
function stubGemini(text: string) {
  const bodies: SentBody[] = []
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as SentBody)
    return new Response(
      JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('GEMINI_API_KEY', 'test-key')
  return { fetchMock, bodies }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('what reaches Gemini', () => {
  it('from generateStructured: the thinking level and the schema, and nothing else', async () => {
    const { fetchMock, bodies } = stubGemini('{"word":"OK"}')
    await generateStructured({ parts: [{ text: 'Say OK.' }], schema: z.object({ word: z.string() }), thinkingLevel: 'MEDIUM' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(Object.keys(bodies[0].generationConfig).sort()).toEqual(['responseJsonSchema', 'responseMimeType', 'thinkingConfig'])
    expect(bodies[0].generationConfig.thinkingConfig).toStrictEqual({ thinkingLevel: 'MEDIUM' })
    expect(bodies[0].generationConfig.responseJsonSchema).toMatchObject({ type: 'object', properties: { word: { type: 'string' } } })
    expect(bodies[0].generationConfig.responseMimeType).toBe('application/json')
    expect(bodies[0].tools).toBeUndefined()
  })

  it('from generateGrounded: the thinking level alone, with the search tool beside it', async () => {
    const { fetchMock, bodies } = stubGemini('one line')
    await generateGrounded({ parts: [{ text: 'Name one step.' }], thinkingLevel: 'LOW' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(bodies[0].generationConfig).toStrictEqual({ thinkingConfig: { thinkingLevel: 'LOW' } })
    expect(bodies[0].tools).toEqual([{ googleSearch: {} }])
  })
})

/** Answers request n with `answers[n]`, recording every body sent. */
function stubSequence(answers: (() => Response)[]) {
  const bodies: unknown[] = []
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)))
    return answers[bodies.length - 1]()
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubEnv('GEMINI_API_KEY', 'test-key')
  return { fetchMock, bodies }
}
const okAnswer = () => new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: '{"word":"OK"}' }] }, finishReason: 'STOP' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
const errorAnswer = (code: number, statusText: string, status: string) => () =>
  new Response(JSON.stringify({ error: { code, message: 'The model said no.', status } }), { status: code, statusText, headers: { 'content-type': 'application/json' } })
const sayOk = () => generateStructured({ parts: [{ text: 'Say OK.' }], schema: z.object({ word: z.string() }), thinkingLevel: 'LOW' }, undefined, async () => {})

describe('the retry policy, against the errors the plugin really throws', () => {
  it('retries a 503 once, sending the same request again', async () => {
    const { fetchMock, bodies } = stubSequence([errorAnswer(503, 'Service Unavailable', 'UNAVAILABLE'), okAnswer])
    await expect(sayOk()).resolves.toEqual({ word: 'OK' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(bodies[1]).toEqual(bodies[0])
  })

  it('throws a 400 after one request, with the plugin’s GenkitError as the cause', async () => {
    const { fetchMock } = stubSequence([errorAnswer(400, 'Bad Request', 'INVALID_ARGUMENT')])
    await expect(sayOk()).rejects.toMatchObject({ name: 'FlowOutputError', cause: { name: 'GenkitError', status: 'INVALID_ARGUMENT' } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('keeps a 403’s provider text out of the message, and in the cause', async () => {
    const leak = "Permission denied: Consumer 'api_key:AIzaFICTIONAL-not-a-key' has been suspended. projects/123456789012"
    stubSequence([() => new Response(JSON.stringify({ error: { code: 403, message: leak, status: 'PERMISSION_DENIED' } }), { status: 403, statusText: 'Forbidden', headers: { 'content-type': 'application/json' } })])
    const error = (await sayOk().catch((e: unknown) => e)) as Error
    expect(error).toMatchObject({ name: 'FlowOutputError', message: 'generateStructured was refused (HTTP 403)' })
    expect(error.message).not.toContain('AIzaFICTIONAL-not-a-key')
    expect(error.message).not.toContain('projects/123456789012')
    expect((error.cause as Error).message).toContain('AIzaFICTIONAL-not-a-key')
  })

  it('retries a request that never reached the API', async () => {
    const { fetchMock } = stubSequence([() => { throw new TypeError('fetch failed') }, okAnswer])
    await expect(sayOk()).resolves.toEqual({ word: 'OK' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
