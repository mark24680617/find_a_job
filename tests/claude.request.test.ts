import { describe, expect, it } from 'vitest'
import { z } from 'genkit'
import {
  FALLBACK_BETA,
  MAX_TOKENS,
  NotSent,
  buildParams,
  settingKey,
  toClaudeSchema,
  type ModelRequest,
} from '@/ai/claude'

// The request the adapter sends, built without I/O: what reaches Claude is decided here, so a
// sampling parameter, a lost fallback or an open object is caught before any call is made.

const req = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  system: 'SYS',
  parts: [{ text: 'hello' }],
  schema: z.object({ a: z.string().min(2) }),
  setting: { model: 'claude-opus-5-5', effort: 'high' },
  ...over,
})

/** Every node of a JSON Schema whose `type` is `'object'`, found by walking the whole tree. */
function objectsIn(node: unknown): Record<string, unknown>[] {
  if (Array.isArray(node)) return node.flatMap(objectsIn)
  if (typeof node !== 'object' || node === null) return []
  const rec = node as Record<string, unknown>
  const own = rec.type === 'object' ? [rec] : []
  return [...own, ...Object.values(rec).flatMap(objectsIn)]
}

describe('buildParams', () => {
  it('sends the setting, adaptive thinking, the format and the Opus 4.8 fallback', () => {
    const p = buildParams(req())
    expect(p.model).toBe('claude-opus-5-5')
    expect(p.max_tokens).toBe(MAX_TOKENS)
    expect(p.thinking).toEqual({ type: 'adaptive' })
    expect(p.output_config).toEqual({
      effort: 'high',
      format: { type: 'json_schema', schema: toClaudeSchema(req().schema) },
    })
    expect(p.betas).toEqual([FALLBACK_BETA])
    expect(p.fallbacks).toEqual([{ model: 'claude-opus-4-8' }])
    expect(p.system).toBe('SYS')
  })

  // Each primary model accepts only its own fallbacks (GET /v1/models/{id}, 2026-12-07): Opus 5.5
  // allows Opus 4.8 or Opus 5, Sonnet 5.5 only Sonnet 5. Any other entry makes the request invalid.
  it('falls back to the model each primary allows', () => {
    const opus = buildParams(req({ setting: { model: 'claude-opus-5-5', effort: 'high' } }))
    const sonnet = buildParams(req({ setting: { model: 'claude-sonnet-5-5', effort: 'medium' } }))
    expect(opus.fallbacks).toEqual([{ model: 'claude-opus-4-8' }])
    expect(sonnet.fallbacks).toEqual([{ model: 'claude-sonnet-5' }])
  })

  it('never sends a sampling parameter, a budget, a tool or a prefill', () => {
    const json = JSON.stringify(buildParams(req()))
    for (const k of ['temperature', 'top_p', 'top_k', 'budget_tokens', 'tool_choice', '"tools"']) {
      expect(json).not.toContain(k)
    }
    expect(buildParams(req()).messages).toHaveLength(1)
    expect(buildParams(req()).messages[0].role).toBe('user')
  })

  it('omits system when the request has none', () => {
    expect('system' in buildParams(req({ system: undefined }))).toBe(false)
  })

  it('sends PDFs as documents and PNG/JPEG/WebP as images, in the parts order', () => {
    const pdf = { media: { url: 'data:application/pdf;base64,JVBERg==', contentType: 'application/pdf' } }
    const png = { media: { url: 'data:image/png;base64,iVBORw==', contentType: 'image/png' } }
    const blocks = buildParams(req({ parts: [{ text: 'a' }, pdf, png, { text: 'b' }] })).messages[0].content
    expect(blocks).toEqual([
      { type: 'text', text: 'a' },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' } },
      { type: 'text', text: 'b' },
    ])
  })

  it('refuses any other media type, and a URL that is not base64 data, before sending', () => {
    for (const media of [
      { url: 'data:image/gif;base64,R0lG', contentType: 'image/gif' },
      { url: 'https://x/y.pdf', contentType: 'application/pdf' },
    ]) {
      expect(() => buildParams(req({ parts: [{ media }] }))).toThrow(/unsupported media/)
      expect(() => buildParams(req({ parts: [{ media }] }))).toThrow(NotSent)
    }
  })
})

describe('toClaudeSchema', () => {
  it('closes every object and strips length and range keywords', () => {
    const s = toClaudeSchema(
      z.object({ a: z.string().min(2).max(9), n: z.number().int().min(0), o: z.object({ b: z.string() }).nullable() }),
    )
    const text = JSON.stringify(s)
    for (const k of ['"minLength"', '"maxLength"', '"minimum"', '"maximum"']) expect(text).not.toContain(k)
    const objects = objectsIn(s)
    // The root and the nullable inner object, so the walk below is not vacuously true.
    expect(objects.length).toBeGreaterThanOrEqual(2)
    expect(objects.every((o) => o.additionalProperties === false)).toBe(true)
  })

  it('refuses an open-keyed object, before any request is sent', () => {
    expect(() => toClaudeSchema(z.object({ m: z.record(z.string()) }))).toThrow(/open-keyed object at m/)
    expect(() => toClaudeSchema(z.object({ m: z.record(z.string()) }))).toThrow(NotSent)
  })

  it('refuses a passthrough object, naming where it is', () => {
    const s = z.object({ list: z.array(z.object({ x: z.string() }).passthrough()) })
    expect(() => toClaudeSchema(s)).toThrow(/open-keyed object at list\[\]/)
  })

  // A sub-schema used twice became a JSON pointer to its first place (`#/properties/...`), and
  // the API refuses any reference outside `$defs` with a 400 (live probe, 2026-12-07).
  it('writes a reused sub-schema out in full, never as a $ref', async () => {
    const { LetterheadFillOutSchema, ReconcileOutSchema, TakeHomeSynthesizeOutSchema } = await import('@/ai/schemas')
    for (const s of [LetterheadFillOutSchema, ReconcileOutSchema, TakeHomeSynthesizeOutSchema]) {
      expect(JSON.stringify(toClaudeSchema(s))).not.toContain('$ref')
    }
  })

  // ProfileIngestOutSchema keeps its open `z.record` for the record the app stores; what is sent
  // in its place names the eight standard keys, each a string, and requires every one.
  it('converts the profile wire schema, whose standard answers are the eight standard keys, all required', async () => {
    const { ProfileIngestWireSchema } = await import('@/ai/schemas')
    const { STANDARD_KEYS } = await import('@/ai/prompts/profileIngest')
    expect(() => toClaudeSchema(ProfileIngestWireSchema)).not.toThrow()
    const answers = (toClaudeSchema(ProfileIngestWireSchema).properties as Record<string, Record<string, unknown>>)
      .standardAnswers
    expect(STANDARD_KEYS).toHaveLength(8)
    expect(Object.keys(answers.properties as object).sort()).toEqual([...STANDARD_KEYS].sort())
    expect([...(answers.required as string[])].sort()).toEqual([...STANDARD_KEYS].sort())
    expect(answers.additionalProperties).toBe(false)
  })

  it('converts every exported *OutSchema except ProfileIngestOutSchema, with no $ref', async () => {
    const schemas = await import('@/ai/schemas')
    const out = Object.entries(schemas).filter(([k]) => k.endsWith('OutSchema') && k !== 'ProfileIngestOutSchema')
    expect(out.length).toBeGreaterThan(15)
    for (const [k, s] of out) {
      expect(() => toClaudeSchema(s as z.ZodTypeAny), k).not.toThrow()
      expect(JSON.stringify(toClaudeSchema(s as z.ZodTypeAny)), k).not.toContain('$ref')
    }
  })
})

it('settingKey', () => {
  expect(settingKey({ model: 'claude-sonnet-5-5', effort: 'medium' })).toBe('claude-sonnet-5-5/medium')
})
