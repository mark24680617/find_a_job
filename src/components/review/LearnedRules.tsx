'use client'

import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/apiFetch'
import { readable } from '@/lib/readable'
import type { VoiceRule } from '@/lib/types'

/**
 * What a save just learned about how the person writes. Finalize distils voice rules from the
 * edit, and every later draft follows them — so each one is shown here, once, as
 * "Learned: <rule>". Keep lets it stand and clears the line; Remove takes that one rule out of
 * the profile through its own route (never the whole-profile PUT, which from here would write
 * back a stale copy of everything else) and clears the line once it is gone. Nothing is shown
 * when nothing was learned, or once every line has been answered.
 *
 * The pane remounts this on each save that learns something, so a line answered after one save
 * never hides a line from the next.
 */

const isVoiceRule = (v: unknown): v is VoiceRule =>
  typeof v === 'object' &&
  v !== null &&
  ['rule', 'evidence', 'createdAt'].every((k) => typeof (v as Record<string, unknown>)[k] === 'string')

/** The rules a finalize answer says it learned. Anything that is not one reads as none. */
export function learnedFrom(res: unknown): VoiceRule[] {
  if (typeof res !== 'object' || res === null) return []
  const { newRules } = res as { newRules?: unknown }
  return Array.isArray(newRules) ? newRules.filter(isVoiceRule) : []
}

/** Rules from one save share a `createdAt`, so the text is what tells them apart. */
const keyOf = (r: VoiceRule) => `${r.createdAt}\n${r.rule}`

/**
 * True when nothing holds the keyboard — the control that had it was disabled or removed. Focus
 * is only ever put back then, never taken from wherever the person has since gone.
 */
const focusLost = () => document.activeElement === null || document.activeElement === document.body

export function LearnedRules({ rules }: { rules: VoiceRule[] }) {
  const [dismissed, setDismissed] = useState<string[]>([])
  const listRef = useRef<HTMLUListElement>(null)
  /** Where the line just cleared stood; set just before it goes, read once by the effect below. */
  const clearedAt = useRef<number | null>(null)

  // The line that held the keyboard has gone, so focus moves to the line that took its place (or
  // the one above it, when it was the last). When no line is left there is nothing to move to.
  useEffect(() => {
    const at = clearedAt.current
    if (at === null) return
    clearedAt.current = null
    const lines = listRef.current?.querySelectorAll('li')
    if (!lines?.length || !focusLost()) return
    lines[Math.min(at, lines.length - 1)].querySelector('button')?.focus()
  })

  const left = rules.filter((r) => !dismissed.includes(keyOf(r)))
  if (left.length === 0) return null

  return (
    <ul ref={listRef} className="basis-full space-y-2 border-t border-line pt-3">
      {left.map((rule, i) => (
        <LearnedLine
          key={keyOf(rule)}
          rule={rule}
          onDone={() => {
            clearedAt.current = i
            setDismissed((d) => [...d, keyOf(rule)])
          }}
        />
      ))}
    </ul>
  )
}

function LearnedLine({ rule, onDone }: { rule: VoiceRule; onDone: () => void }) {
  const [removing, setRemoving] = useState(false)
  const [error, setError] = useState('')
  const removeRef = useRef<HTMLButtonElement>(null)
  /** Set when a remove fails; read once by the effect below, after the render that re-enables it. */
  const refocus = useRef(false)

  // Remove disables itself while its request runs, which drops the keyboard to the page. When
  // the request fails the line stays, so focus goes back to Remove — beside the alert that says
  // why, and one keypress from trying again.
  useEffect(() => {
    if (!refocus.current) return
    refocus.current = false
    if (focusLost()) removeRef.current?.focus()
  })

  async function remove() {
    setRemoving(true)
    setError('')
    try {
      await apiFetch('/api/profile/voice-rules', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rule: rule.rule, createdAt: rule.createdAt }),
      })
      onDone()
    } catch (err) {
      setError(readable(err instanceof Error ? err.message : '') || 'That rule wasn’t removed. Try again.')
      refocus.current = true
    } finally {
      setRemoving(false)
    }
  }

  return (
    <li className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
      <p className="min-w-0 max-w-[62ch] leading-relaxed text-ink">
        <span className="text-ink-3">Learned:</span> {rule.rule}
      </p>
      {/* Keep is held too while Remove runs: clearing the line then would hide a failure, and
          the rule would stay in the profile with nothing left on screen to say so. */}
      <span className="flex gap-x-4">
        <button
          type="button"
          aria-label={`Keep voice rule: ${rule.rule}`}
          className="btn-link"
          disabled={removing}
          onClick={onDone}
        >
          Keep
        </button>
        <button
          ref={removeRef}
          type="button"
          aria-label={`Remove voice rule: ${rule.rule}`}
          className="btn-link hover:text-danger"
          disabled={removing}
          onClick={() => void remove()}
        >
          Remove
        </button>
      </span>
      {error && (
        <p role="alert" className="basis-full text-danger">
          {error}
        </p>
      )}
    </li>
  )
}
