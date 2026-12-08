import { normalizeWs } from '@/lib/research/quotes'

/**
 * A learned voice rule steers every later draft, so it is kept only when its evidence quotes
 * the edit it was learned from (spec §4, 2026-11-19 workflow fixes). The evidence is read as
 * fragments: the quoted spans when there are any; otherwise the pieces between arrows, which
 * is the whole evidence when there is no arrow either. Pure and client-safe.
 */
export function evidenceFragments(evidence: string): string[] {
  const quoted = [...evidence.matchAll(/“([^”]*)”|"([^"]*)"/g)].map((m) => m[1] ?? m[2])
  const pieces = quoted.length > 0 ? quoted : evidence.split(/→|->|=>/)
  return pieces.map(normalizeWs).filter((p) => p !== '')
}

/**
 * The longest evidence read at all. A real evidence is a short quote; this is model output with
 * no length limit of its own, and the cap bounds the regex work done on it.
 */
export const EVIDENCE_CAP = 1000

/** True when there is at least one fragment and every one occurs in the draft or the final. */
export function evidenceHolds(evidence: string, draft: string, final: string): boolean {
  if (evidence.length > EVIDENCE_CAP) return false
  const fragments = evidenceFragments(evidence)
  const texts = [normalizeWs(draft), normalizeWs(final)]
  return fragments.length > 0 && fragments.every((f) => texts.some((t) => t.includes(f)))
}
