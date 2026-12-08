import { requireUser } from '@/lib/auth'
import { getInterview, setInterviewDatetime } from '@/lib/db'
import { DATE_ASK, ISO_WITH_ZONE } from '@/lib/rounds'

// One round by id, for its own page, and the one correction the page makes to it: its time.
// Node runtime (the default).

type Ctx = { params: Promise<{ id: string; rid: string }> }

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const user = await requireUser(req)
  if (user instanceof Response) return user
  const { id, rid } = await ctx.params
  const round = await getInterview(user.uid, id, rid)
  if (!round) return Response.json({ error: 'not found' }, { status: 404 })
  return Response.json(round)
}

/**
 * Set the round's time, or clear it with `null`. A time must carry its zone, for the reason the
 * notice's own time must: a zoneless one would be read in the server's UTC. Setting a time
 * answers the date question, so `DATE_ASK` goes; clearing it leaves the asks as they are.
 */
export async function PATCH(req: Request, ctx: Ctx): Promise<Response> {
  const user = await requireUser(req)
  if (user instanceof Response) return user

  const body: unknown = await req.json().catch(() => null)
  const datetime =
    typeof body === 'object' && body !== null && !Array.isArray(body)
      ? (body as Record<string, unknown>).datetime
      : undefined
  if (
    !(
      datetime === null ||
      (typeof datetime === 'string' && ISO_WITH_ZONE.test(datetime) && !Number.isNaN(Date.parse(datetime)))
    )
  ) {
    return Response.json({ error: 'datetime must be an ISO 8601 time with a zone, or null' }, { status: 400 })
  }

  const { id, rid } = await ctx.params
  const round = await getInterview(user.uid, id, rid)
  if (!round) return Response.json({ error: 'not found' }, { status: 404 })

  const asks = round.askHuman ?? []
  const askHuman = datetime === null ? asks : asks.filter((a) => a.question !== DATE_ASK.question)
  await setInterviewDatetime(user.uid, id, rid, datetime, askHuman)

  const stored = await getInterview(user.uid, id, rid)
  if (!stored) return Response.json({ error: 'not found' }, { status: 404 })
  return Response.json(stored)
}
