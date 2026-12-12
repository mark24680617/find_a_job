import { type ClaudeSetting, generateStructured, type StructuredCall } from '@/ai/model'
import { buildProcessDigestPrompt, type ProcessDigestPromptInput } from '@/ai/prompts/processDigest'
import { ProcessDigestOutSchema, type ProcessDigestOut } from '@/ai/schemas'
import { verifyQuotes } from '@/lib/research/quotes'

/**
 * Summarising one page is transcription-shaped work. It was set to LOW on Gemini because the
 * 2026-09-14 evaluation found no measurable gain from thinking here (docs/notes/deps.md, "Thinking
 * levels per flow — evaluated 2026-09-14").
 *
 * On Claude it runs at Opus `medium`, kept there by measurement (docs/notes/deps.md, "Claude
 * settings per flow — measured 2026-12-10").
 */
const SETTING: ClaudeSetting = { model: 'claude-opus-5-5', effort: 'medium' }

export interface ProcessDigest {
  takeaways: string[]
  /** Each stage the write-up describes, for the synthesis alone: never stored on the guide. */
  stages: ProcessDigestOut['stages']
  questionsReported: string[]
  quotes: string[]
  publishedAt?: string
  /** Whether the write-up is somebody's own account rather than a prep site's summary. */
  firstHand: boolean
}

/** One write-up in — what to take from it out, with every quote checked against the text. */
export async function runProcessDigest(input: ProcessDigestPromptInput, generate?: StructuredCall): Promise<ProcessDigest> {
  const { system, parts } = buildProcessDigestPrompt(input)
  const out = await generateStructured(
    { parts, system, schema: ProcessDigestOutSchema, setting: SETTING },
    generate,
  )
  return {
    takeaways: out.takeaways,
    stages: out.stages,
    questionsReported: out.questionsReported,
    // The prompt asks for verbatim; this is where the asking stops and the property begins.
    quotes: verifyQuotes(out.quotes, input.text),
    firstHand: out.firstHand,
    ...(out.publishedAt ? { publishedAt: out.publishedAt } : {}),
  }
}
