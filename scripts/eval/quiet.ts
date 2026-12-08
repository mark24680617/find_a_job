/**
 * The logger the eval gives Genkit in place of its default, which writes every level to stderr with
 * `console.*`, outside the command's mask: the Gemini plugin logs each refused request whole, and a
 * 403 for a suspended key repeats the key. Here only an error prints, as one line through `redact`:
 * the first line of its message, cut to 200 characters once masked. Pure.
 */
import { redact } from './args'

/** The first line of what was logged, never a throw. */
function firstLine(message: unknown): string {
  try {
    const text = message instanceof Error ? message.message : typeof message === 'string' ? message : String(message)
    return text.split(/[\r\n]/)[0]
  } catch {
    return `an unprintable ${typeof message}`
  }
}

/** For `logger.init` from genkit/logging. Genkit passes an error's metadata, its stack among it, as a second argument: never printed. */
export function quietLogger(print: (line: string) => void): Record<'debug' | 'info' | 'warn' | 'error', (...args: unknown[]) => void> {
  const drop = () => {}
  return {
    debug: drop,
    info: drop,
    warn: drop,
    error: (...args: unknown[]) => {
      try {
        print(`genkit: ${redact(firstLine(args[0])).slice(0, 200)}`)
      } catch {
        // A closed output must not throw into the code that logged: the plugin logs inside its own catch.
      }
    },
  }
}
