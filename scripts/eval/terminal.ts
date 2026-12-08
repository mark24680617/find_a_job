/**
 * The reader behind a paid run's last check (`confirm` in command.ts): one line typed at the
 * terminal the run was started at.
 */
import { createInterface } from 'node:readline'

type End<S> = S & { isTTY?: boolean }

/**
 * One line typed at the terminal, read only when stdin and stdout are both terminals, and itself
 * null when either is not; the line read is null on Ctrl-D at an empty line, or on Ctrl-C, which
 * readline's raw mode delivers here, not as a signal.
 */
export function terminalConfirm(
  stdin: End<NodeJS.ReadableStream>,
  stdout: End<NodeJS.WritableStream>,
): (() => Promise<string | null>) | null {
  if (!stdin.isTTY || !stdout.isTTY) return null
  return () =>
    new Promise<string | null>((answer) => {
      const rl = createInterface({ input: stdin, output: stdout, terminal: true })
      const done = (line: string | null) => {
        answer(line)
        rl.close()
      }
      rl.once('line', done)
      rl.once('SIGINT', () => done(null))
      rl.once('close', () => answer(null))
    })
}
