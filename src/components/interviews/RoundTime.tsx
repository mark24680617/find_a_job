'use client'

import { useEffect, useRef, useState, type Ref } from 'react'
import { apiFetch } from '@/lib/apiFetch'
import { readable } from '@/lib/readable'
import { formatWhen, fromLocalInput, toLocalInput } from '@/lib/rounds'
import type { InterviewRound } from '@/lib/types'

/**
 * Sets the round's time, or clears it with `null`, through the round's own route. The route
 * answers with the round as stored; a refusal is thrown for the caller to show.
 */
export function patchRoundTime(appId: string, roundId: string, datetime: string | null): Promise<InterviewRound> {
  return apiFetch<InterviewRound>(`/api/applications/${appId}/interviews/${roundId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ datetime }),
  })
}

interface Props {
  appId: string
  round: InterviewRound
  /** The route answers with the round as stored; the page replaces its copy with that one. */
  onRound: (round: InterviewRound) => void
}

/**
 * The round's time line — when it is, or that the notice did not say, and who it is with — and
 * the one control that corrects it. A time the notice did not state in its own words is stored
 * as no time, with a question; this is where the person answers it. Quiet at rest: one text
 * action after the line, which opens a `datetime-local` field read in the reader's own zone and
 * sent as UTC. Saving a time also takes the date question off the round — the route does that,
 * and the round it answers with replaces the page's copy.
 */
export function RoundTime({ appId, round, onRound }: Props) {
  const [open, setOpen] = useState(false)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const toggleRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  /** Set just before the state update that closes the field, and read once by the effect below. */
  const focusToggle = useRef(false)

  // The field that was holding the keyboard has gone, so focus goes back to the action that
  // opened it — which now names what a second visit would do. One-shot, as in AssignmentSection:
  // set just before the close, cleared by the first effect after it.
  useEffect(() => {
    if (!focusToggle.current) return
    focusToggle.current = false
    toggleRef.current?.focus()
  })

  const when = formatWhen(round.datetime)
  const takeHome = round.roundType === 'take-home'

  function openField() {
    setValue(toLocalInput(round.datetime))
    setError('')
    setOpen(true)
  }

  function close() {
    focusToggle.current = true
    setOpen(false)
  }

  async function save() {
    setBusy(true)
    setError('')
    try {
      const next = await patchRoundTime(appId, round.id, fromLocalInput(value))
      onRound(next)
      close()
    } catch (err) {
      setError(readable(err instanceof Error ? err.message : '') || 'That time didn’t save. Try again.')
      // Save disabled itself while the request ran, which dropped the keyboard to the page; the
      // field stays open, so focus goes back to the time to correct.
      inputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  async function clear() {
    setBusy(true)
    setError('')
    try {
      const next = await patchRoundTime(appId, round.id, null)
      onRound(next)
      close()
    } catch (err) {
      setError(readable(err instanceof Error ? err.message : '') || 'That time wasn’t cleared. Try again.')
      // As for a failed save: the field stays open, so focus goes back to it.
      inputRef.current?.focus()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-1">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <p className="text-[1.0625rem] text-ink-2">
          {when ? (
            <time dateTime={round.datetime} className="tnum">{takeHome ? `Due ${when}` : when}</time>
          ) : takeHome ? (
            'Deadline not stated'
          ) : (
            'Time not stated'
          )}
          {round.people.length > 0 && <> · with {round.people.join(', ')}</>}
        </p>
        {!open && (
          <button
            ref={toggleRef}
            type="button"
            aria-label={when ? (takeHome ? 'Change the deadline' : 'Change the time') : undefined}
            className="btn-link text-sm"
            onClick={openField}
          >
            {when ? 'Change' : takeHome ? 'Set the deadline' : 'Set the time'}
          </button>
        )}
      </div>

      {open && (
        <RoundTimeField
          takeHome={takeHome}
          hasTime={when !== ''}
          value={value}
          busy={busy}
          error={error}
          inputRef={inputRef}
          onChange={setValue}
          onSave={() => void save()}
          onCancel={close}
          onClear={() => void clear()}
        />
      )}
    </div>
  )
}

export interface RoundTimeFieldProps {
  takeHome: boolean
  hasTime: boolean
  value: string
  busy: boolean
  error: string
  inputRef?: Ref<HTMLInputElement>
  onChange: (value: string) => void
  onSave: () => void
  onCancel: () => void
  onClear: () => void
}

/**
 * The open field, without state, so its markup can be rendered on its own. Clear is a text
 * action after Cancel, not a third box: it loses nothing the notice did not already lack, and
 * it is offered only when there is a stored time to clear.
 */
export function RoundTimeField({
  takeHome,
  hasTime,
  value,
  busy,
  error,
  inputRef,
  onChange,
  onSave,
  onCancel,
  onClear,
}: RoundTimeFieldProps) {
  return (
    <>
      <form
        className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2"
        onSubmit={(e) => {
          e.preventDefault()
          onSave()
        }}
      >
        {/* Focus moves in on open: the action that asked for the field has just gone. The
            picker is drawn by the browser, so it is told which scheme the page is in. */}
        <input
          ref={inputRef}
          type="datetime-local"
          autoFocus
          aria-label={takeHome ? 'Deadline' : 'Time'}
          className="field field-boxed w-auto scheme-light-dark px-3 py-2 text-[0.9375rem] tnum"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <button type="submit" className="btn btn-primary" disabled={value === '' || busy}>
          Save
        </button>
        <button type="button" className="btn btn-quiet" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        {hasTime && (
          <button
            type="button"
            aria-label={takeHome ? 'Clear the deadline' : 'Clear the time'}
            className="btn-link text-sm"
            disabled={busy}
            onClick={onClear}
          >
            Clear
          </button>
        )}
      </form>
      {error !== '' && (
        <p role="alert" className="mt-2 text-sm text-danger">
          {error}
        </p>
      )}
    </>
  )
}
