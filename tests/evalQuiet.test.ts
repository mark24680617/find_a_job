import { describe, it, expect } from 'vitest'
import { quietLogger } from '../scripts/eval/quiet'

const KEYED = 'AIzaFICTIONAL-not-a-key'

const capture = () => {
  const lines: string[] = []
  return { lines, logger: quietLogger((line) => lines.push(line)) }
}

describe('quietLogger', () => {
  it('prints an error as one line, masked, its first line only, cut to 200 characters after masking', () => {
    const { lines, logger } = capture()
    logger.error(`Error fetching: [403 Forbidden] Consumer 'api_key:${KEYED}' has been suspended.\nDetails:\n${KEYED}`)
    // Masked first, then cut: the key is whole when the mask sees it, and the line still fits.
    logger.error(`${'x'.repeat(190)}${KEYED} tail`)
    logger.error('y'.repeat(300))
    expect(lines).toEqual([
      "genkit: Error fetching: [403 Forbidden] Consumer 'api_key:[KEY]' has been suspended.",
      `genkit: ${'x'.repeat(190)}[KEY] tail`,
      `genkit: ${'y'.repeat(200)}`,
    ])
  })

  it('prints an Error by its message, and a value that is not a string', () => {
    const { lines, logger } = capture()
    logger.error(new Error(`refused for ${KEYED}\nat stack`), { 'exception.stacktrace': KEYED })
    logger.error(403)
    logger.error(Object.create(null))
    expect(lines).toEqual(['genkit: refused for [KEY]', 'genkit: 403', 'genkit: an unprintable object'])
  })

  it('never throws into the code that logged, when printing fails', () => {
    const logger = quietLogger(() => {
      throw new Error('write EPIPE')
    })
    expect(() => logger.error('refused')).not.toThrow()
  })

  it('prints nothing below error', () => {
    const { lines, logger } = capture()
    logger.debug(KEYED)
    logger.info(KEYED)
    logger.warn(KEYED)
    expect(lines).toEqual([])
  })
})
