/**
 * The Genkit entry point, which holds the grounded call alone: `generateGrounded`, the one call
 * that may search the web, through Gemini's built-in Google Search. Every structured flow calls
 * Claude, through ./model, instead.
 *
 * Nothing here touches the network at import time: `googleAI()` only registers the
 * plugin, and the API key is read from GEMINI_API_KEY when a call is actually made.
 */
import { genkit, type GenerateOptions } from 'genkit'
import { googleAI } from '@genkit-ai/google-genai'
import type { Part } from './parts'

const ai = genkit({ plugins: [googleAI()] })

/** Exported so a record that names its model cannot drift from the model the grounded call uses. */
export const GEMINI_MODEL = 'gemini-4-hydrogen'

// Passed explicitly on every request so the request object fully describes the call.
const model = googleAI.model(GEMINI_MODEL)

// `Part` lives in ./parts so the Claude adapter can use it without importing this file, which
// starts Genkit with the Gemini plugin; it is re-exported here so every existing importer compiles.
export type { Part } from './parts'

/**
 * How much the model may think — a relative allowance, not a token count. It is the only thinking
 * knob sent: a request carrying both a numeric budget and a level is a 400. `MINIMAL` is left out
 * because this model rejects it, and its `xhigh` because the app does not use it. Measured in
 * docs/notes/deps.md.
 */
export type ThinkingLevel = 'LOW' | 'MEDIUM' | 'HIGH'

/** The Genkit call, injectable so tests can exercise the grounded call without an API key. */
export type GroundedCall = (
  options: GenerateOptions,
) => Promise<{ output: unknown; text?: string; custom?: unknown }>

/**
 * The one instance, exported only so a caller that needs to see how often the model was really
 * reached wraps this rather than standing up a client of its own, which would quietly miss any
 * plugin option added above.
 */
export const callGenkit: GroundedCall = (options) => ai.generate(options)

export interface GenerateGroundedOptions {
  parts: Part[]
  system?: string
  thinkingLevel: ThinkingLevel
}

export interface GroundedResult {
  text: string
  /**
   * The pages Google grounded the answer on — through its redirect, resolved by the caller.
   * A chunk with an empty uri is a placeholder that holds the index: supports cite chunks by
   * position, so one we cannot read still occupies its slot. Consumers skip an empty uri.
   */
  chunks: { title: string; uri: string }[]
  /** Which sentences of the text rest on which chunks. */
  supports: { text: string; chunkIndices: number[] }[]
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : null

/**
 * The one call that may read the web: Gemini's built-in Google Search, and no output
 * schema — grounding and JSON mode do not combine reliably, so the caller parses lines. The
 * sources come out of the response's metadata, never its prose; a model that writes a URL
 * into its text has written nothing this product will show. Errors propagate: whether a
 * refused search is fatal is the caller's call, and here it is not.
 */
export async function generateGrounded(
  opts: GenerateGroundedOptions,
  generate: GroundedCall = callGenkit,
): Promise<GroundedResult> {
  const response = await generate({
    model,
    system: opts.system,
    prompt: opts.parts,
    // The thinking level and the tool; no sampling parameter: Gemini 4 Hydrogen ignores an in-range
    // temperature, top_p or top_k and answers an out-of-range one with a 400 (docs/notes/deps.md).
    config: {
      thinkingConfig: { thinkingLevel: opts.thinkingLevel },
      tools: [{ googleSearch: {} }],
    },
  })
  const candidates = asRecord(response.custom)?.candidates
  const meta = Array.isArray(candidates) ? asRecord(asRecord(candidates[0])?.groundingMetadata) : null
  const chunks: GroundedResult['chunks'] = []
  const rawChunks = meta?.groundingChunks
  if (Array.isArray(rawChunks)) {
    for (const c of rawChunks) {
      const web = asRecord(asRecord(c)?.web)
      // Every raw chunk gets an entry, readable or not: a support names its sources by index
      // into this list, and skipping one would shift every later index onto the wrong page.
      chunks.push(
        web && typeof web.uri === 'string'
          ? { uri: web.uri, title: typeof web.title === 'string' ? web.title : '' }
          : { uri: '', title: '' },
      )
    }
  }
  const supports: GroundedResult['supports'] = []
  const rawSupports = meta?.groundingSupports
  if (Array.isArray(rawSupports)) {
    for (const s of rawSupports) {
      const rec = asRecord(s)
      const segment = asRecord(rec?.segment)
      const indices = rec?.groundingChunkIndices
      if (segment && typeof segment.text === 'string' && Array.isArray(indices)) {
        supports.push({ text: segment.text, chunkIndices: indices.filter((i): i is number => typeof i === 'number') })
      }
    }
  }
  return { text: response.text ?? '', chunks, supports }
}
