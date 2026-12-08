import { requireUser } from '@/lib/auth'
import { getProfile, removeVoiceRules } from '@/lib/db'

// Remove one learned voice rule — the review pane's Remove, right after a save learned it. A
// route of its own rather than the profile PUT: the pane holds no copy of the rest of the
// profile, and a whole-document write from it would put back a stale one. Node runtime (the
// default): `@/lib/db` reaches Firestore through firebase-admin.
//
// A rule is named by its text and the time it was learned, and every stored rule matching both
// comes out. One already gone is `removed: false` and still a 200, so a second click is
// harmless; the profile is written only when something was removed, and then by an
// `arrayRemove` of the stored objects found, never a rewrite of the whole document — so a
// profile write landing between the read and this one is not reverted.

export async function DELETE(req: Request): Promise<Response> {
  const user = await requireUser(req)
  if (user instanceof Response) return user

  const body: unknown = await req.json().catch(() => null)
  const { rule, createdAt } = (typeof body === 'object' && body !== null && !Array.isArray(body)
    ? body
    : {}) as Record<string, unknown>
  if (typeof rule !== 'string' || typeof createdAt !== 'string') {
    return Response.json({ error: 'send the rule and when it was learned' }, { status: 400 })
  }

  const profile = await getProfile(user.uid)
  const matches = profile.voiceRules.filter((r) => r.rule === rule && r.createdAt === createdAt)
  const voiceRules = profile.voiceRules.filter((r) => !matches.includes(r))
  const removed = matches.length > 0
  if (removed) await removeVoiceRules(user.uid, matches)
  return Response.json({ removed, voiceRules })
}
