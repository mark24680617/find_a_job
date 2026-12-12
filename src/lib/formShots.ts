/**
 * What the Claude API will read of a form's screenshots (vision docs, "Request limits", checked
 * 2026-12-11): no image over 8000 px on either side, and in a request with more than 20 images,
 * none over a stricter size. An image past either fails the whole parse with a 400, which the
 * screen can only answer with "try again". So the intake refuses an image over MAX_SHOT_SIDE, and
 * a shot past MAX_SHOTS, itself and says what to do instead, and the parse route refuses a request
 * with more than MAX_SHOTS.
 *
 * Shared by the intake screen and the parse route, as `@/lib/assignment`'s PDF cap is, so the two
 * cannot drift apart.
 */
export const MAX_SHOT_SIDE = 8000
export const MAX_SHOTS = 20

/** Whether an image this size is past what Claude reads: over MAX_SHOT_SIDE px on either side. */
export const tooLargeToRead = (width: number, height: number): boolean =>
  width > MAX_SHOT_SIDE || height > MAX_SHOT_SIDE
