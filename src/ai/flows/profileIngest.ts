import { type ClaudeSetting, generateStructured, type StructuredCall } from '@/ai/model'
import { buildProfileIngestPrompt, type ProfileIngestInput } from '@/ai/prompts/profileIngest'
import { ProfileIngestWireSchema, type ProfileIngestOut } from '@/ai/schemas'

/**
 * Extraction over a whole resume: the model has to hold the document in mind while splitting it
 * into atomic claims and finding the verbatim snippet behind each one. It was at MEDIUM on Gemini
 * as a hedge: the levels scored within noise, but the only unsupported employer tag came from no
 * thinking, and the story path saves extracted facts without review (docs/notes/deps.md, "Thinking
 * levels per flow — evaluated 2026-09-14").
 *
 * On Claude it runs at Opus `high`, kept there by measurement (docs/notes/deps.md, "Claude
 * settings per flow — measured 2026-12-10").
 */
const SETTING: ClaudeSetting = { model: 'claude-opus-5-5', effort: 'high' }

/**
 * Resume PDF and/or pasted notes in, cited facts and a gaps list out. The wire schema names the
 * eight standard keys; what it parses to is a `ProfileIngestOut` like any stored one.
 */
export async function runProfileIngest(
  input: ProfileIngestInput,
  generate?: StructuredCall,
): Promise<ProfileIngestOut> {
  const { system, parts } = buildProfileIngestPrompt(input)
  return generateStructured(
    { parts, system, schema: ProfileIngestWireSchema, setting: SETTING },
    generate,
  )
}
