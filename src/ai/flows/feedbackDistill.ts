import { type ClaudeSetting, generateStructured, type StructuredCall } from '@/ai/model'
import { buildFeedbackDistillPrompt, type FeedbackDistillInput } from '@/ai/prompts/feedbackDistill'
import { FeedbackDistillOutSchema, type FeedbackDistillOut } from '@/ai/schemas'

/**
 * Naming the difference between two short answers is a narrow, local read — no weighing of facts
 * against a posting, no counting, no choosing an angle. It was at MEDIUM because, on
 * gemini-4-hydrogen, fewer of its rules failed the finalize route's evidence check there than at
 * LOW (0.33 a call against 0.67–1.0; three samples a run, so a lean, not a finding). The save of an
 * edited final waits for it: about 4 s at MEDIUM against 2.4 s at LOW, median (docs/notes/deps.md,
 * "Thinking levels on gemini-4-hydrogen — measured 2026-12-07").
 *
 * On Claude it runs at Opus `high`, kept there by measurement (docs/notes/deps.md, "Claude
 * settings per flow — measured 2026-12-10").
 */
const SETTING: ClaudeSetting = { model: 'claude-opus-5-5', effort: 'high' }

/** An AI draft and the human's final edit of it in, at most three durable voice rules out. */
export async function runFeedbackDistill(
  input: FeedbackDistillInput,
  generate?: StructuredCall,
): Promise<FeedbackDistillOut> {
  const { system, parts } = buildFeedbackDistillPrompt(input)
  return generateStructured(
    { parts, system, schema: FeedbackDistillOutSchema, setting: SETTING },
    generate,
  )
}
