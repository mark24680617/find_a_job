import { describe, it, expect } from 'vitest'
import { MAX_SHOT_SIDE, MAX_SHOTS, tooLargeToRead } from '@/lib/formShots'

// The Claude API refuses an image over 8000 px on either side, and past 20 images in one request
// holds every image to a stricter size (vision docs, "Request limits", checked 2026-12-11). A
// full-page capture of a long form at 2x density passes 8000 px easily, and the parse would then
// fail with a "try again" that cannot help, so the intake refuses it first and says why.
describe('form screenshots', () => {
  it('are held to the API’s limits', () => {
    expect(MAX_SHOT_SIDE).toBe(8000)
    expect(MAX_SHOTS).toBe(20)
  })

  it.each([
    [1, 1],
    [1440, 7999],
    [8000, 8000],
    [8000, 1],
  ])('takes a %i × %i px image', (width, height) => {
    expect(tooLargeToRead(width, height)).toBe(false)
  })

  it.each([
    [1440, 8001],
    [8001, 900],
    [2880, 24000],
    [9000, 9000],
  ])('refuses a %i × %i px image, over 8000 px on a side', (width, height) => {
    expect(tooLargeToRead(width, height)).toBe(true)
  })
})
