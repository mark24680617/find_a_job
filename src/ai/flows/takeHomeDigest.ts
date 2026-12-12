import { type ClaudeSetting, generateStructured, type StructuredCall } from '@/ai/model'
import { buildTakeHomeDigestPrompt, type TakeHomeDigestPromptInput } from '@/ai/prompts/takeHomeDigest'
import { TakeHomeDigestOutSchema, type TakeHomeDigestOut } from '@/ai/schemas'
import { verifyQuotes } from '@/lib/research/quotes'

/**
 * Summarising one page is transcription-shaped work, as the process map's digest is. It was set to
 * LOW on Gemini because the 2026-09-14 evaluation found no measurable gain from thinking here
 * (docs/notes/deps.md, "Thinking levels per flow — evaluated 2026-09-14").
 *
 * On Claude it runs at Opus `medium`, kept there by measurement (docs/notes/deps.md, "Claude
 * settings per flow — measured 2026-12-10").
 */
const SETTING: ClaudeSetting = { model: 'claude-opus-5-5', effort: 'medium' }

/**
 * One write-up in — what it says about this company's take-home out, with every quote checked
 * against the text it claims to come from.
 *
 * The whole digest comes back, empty fields and all. Whether a digest is worth keeping is the
 * run's decision and not this flow's: `researchTakeHome` returns `null` to `readGuides` when
 * `takeaways` is empty, which leaves the source unread and frees its slot for the next page. A
 * flow that returned `null` itself would be making the same call in two places, and the caller
 * would still have to make it — `readGuides` is the only thing that knows what a `null` costs.
 */
export async function runTakeHomeDigest(
  input: TakeHomeDigestPromptInput,
  generate?: StructuredCall,
): Promise<TakeHomeDigestOut> {
  const { system, parts } = buildTakeHomeDigestPrompt(input)
  const out = await generateStructured(
    { parts, system, schema: TakeHomeDigestOutSchema, setting: SETTING },
    generate,
  )
  // The prompt asks for verbatim; this is where the asking stops and the property begins.
  return { ...out, quotes: verifyQuotes(out.quotes, input.text) }
}
