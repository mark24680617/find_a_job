import { describe, it, expect } from 'vitest'
import { readable } from '@/lib/readable'

describe('readable', () => {
  it('hides a message that names generateStructured — it names a function, not a sentence for a reader', () => {
    for (const msg of [
      'generateStructured was refused (HTTP 403)',
      'generateStructured failed after one retry (no response)',
      'generateStructured failed after one retry: years: Required',
    ]) {
      expect(readable(msg), msg).toBe('')
    }
  })

  it('still shows a short sentence, trimmed', () => {
    expect(readable('  over the limit: 130 words against a limit of 100 words ')).toBe(
      'over the limit: 130 words against a limit of 100 words',
    )
  })
})
