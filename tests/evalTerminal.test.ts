import { describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { terminalConfirm } from '../scripts/eval/terminal'

/** A stream standing in for one end of a terminal, or for a pipe when `isTTY` is false. */
const end = (isTTY: boolean) => Object.assign(new PassThrough(), { isTTY, setRawMode: vi.fn() })

describe('terminalConfirm: the one line a paid run asks for, read only at an interactive terminal', () => {
  it.each([
    ['stdin is not a terminal', false, true],
    ['stdout is not a terminal', true, false],
    ['neither is a terminal', false, false],
  ])('is null when %s', (_, stdinIsTTY, stdoutIsTTY) => {
    expect(terminalConfirm(end(stdinIsTTY), end(stdoutIsTTY))).toBeNull()
  })

  it('reads the line typed, ended by Enter', async () => {
    const stdin = end(true)
    const answer = terminalConfirm(stdin, end(true))!()
    stdin.write('13.42\r')
    expect(await answer).toBe('13.42')
  })

  it('reads Ctrl-C as no answer', async () => {
    const stdin = end(true)
    const answer = terminalConfirm(stdin, end(true))!()
    stdin.write('13.4\x03')
    expect(await answer).toBeNull()
  })

  it('reads the end of input as no answer', async () => {
    const stdin = end(true)
    const answer = terminalConfirm(stdin, end(true))!()
    stdin.end()
    expect(await answer).toBeNull()
  })
})
