import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Application, ParsedJob, Question } from '@/lib/types'
import type { FormParseOut } from '@/ai/schemas'
import { newCoverLetter } from '@/lib/letter/letterhead'

// The handler with everything behind it faked: no Admin SDK, no model call. What is under
// test is the parse contract — what counts as a form worth sending, what a parsed question
// becomes on the record, and the one field this route is allowed to overwrite on `parsed`.

const { requireUser, getApplication, updateApplication } = vi.hoisted(() => ({
  requireUser: vi.fn(),
  getApplication: vi.fn(),
  updateApplication: vi.fn(),
}))
const { runFormParse } = vi.hoisted(() => ({ runFormParse: vi.fn() }))

vi.mock('@/lib/auth', () => ({ requireUser }))
vi.mock('@/lib/db', () => ({ getApplication, updateApplication }))
vi.mock('@/ai/flows/formParse', () => ({ runFormParse }))

import { POST } from '@/app/api/applications/[id]/questions/parse/route'
import { FlowOutputError } from '@/ai/model'

const parsed: ParsedJob = {
  company: 'TRM Labs',
  role: 'Account Director',
  roleFacts: ['remote'],
  gates: [{ requirement: '8 years', met: 'no', posture: 'explicit', note: 'Minimum 8 years' }],
  themes: ['backend'],
  scope: 'unknown',
  advisory: 'Skip: the 8-year minimum is explicit.',
}

const application = (over: Partial<Application> = {}): Application => ({
  id: 'app-1',
  company: 'TRM Labs',
  role: 'Account Director',
  jdRaw: 'Build a safer world.',
  adapter: 'ashby',
  parsed,
  questions: [],
  status: 'draft',
  timeline: [{ event: 'created', at: '2026-08-27T00:00:00.000Z' }],
  createdAt: '2026-08-27T00:00:00.000Z',
  ...over,
})

const out: FormParseOut = {
  questions: [
    {
      q: 'Why do you want to work here?',
      constraints: { limit: 500, unit: 'chars', type: 'long-text', required: true },
    },
    { q: 'Where are you based?', constraints: { type: 'short-text', required: false } },
  ],
  scope: 'per-application',
  scopeEvidence: 'Application for Account Director',
}

const png = { base64: 'c2hvdA==', mime: 'image/png' }

const post = (body: unknown) =>
  new Request('https://example.test/api/applications/app-1/questions/parse', {
    method: 'POST',
    body: JSON.stringify(body),
  })

const ctx = (id: string) => ({ params: Promise.resolve({ id }) })

const patchOf = () => updateApplication.mock.calls[0][2] as Partial<Application>

beforeEach(() => {
  vi.resetAllMocks()
  requireUser.mockResolvedValue({ uid: 'user-1' })
  getApplication.mockResolvedValue(application())
  runFormParse.mockResolvedValue(out)
})

describe('POST .../questions/parse — what it accepts', () => {
  it('400s when neither text nor an image was sent, without touching the model', async () => {
    for (const bad of [{}, { text: '' }, { images: [] }, { text: '', images: [] }, null]) {
      expect((await POST(post(bad), ctx('app-1'))).status).toBe(400)
    }
    expect(runFormParse).not.toHaveBeenCalled()
    expect(updateApplication).not.toHaveBeenCalled()
  })

  it('400s a file type the model cannot look at, rather than sending it blind', async () => {
    for (const mime of ['image/gif', 'application/pdf', 'text/plain', '']) {
      const res = await POST(post({ images: [{ base64: 'c2hvdA==', mime }] }), ctx('app-1'))
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining('image/png') })
    }
    expect(runFormParse).not.toHaveBeenCalled()
  })

  it('400s an image entry that carries no data', async () => {
    for (const bad of [{ mime: 'image/png' }, { base64: '', mime: 'image/png' }, 'not an object', null]) {
      expect((await POST(post({ images: [bad] }), ctx('app-1'))).status).toBe(400)
    }
    expect(runFormParse).not.toHaveBeenCalled()
  })

  it('400s an images field that is not a list of images', async () => {
    for (const bad of ['c2hvdA==', { base64: 'c2hvdA==', mime: 'image/png' }, 7]) {
      expect((await POST(post({ images: bad }), ctx('app-1'))).status).toBe(400)
    }
    expect(runFormParse).not.toHaveBeenCalled()
  })

  // Past 20 images in one request the Claude API holds every image to a stricter size, so a
  // request that sends more is refused here rather than sent and refused there.
  it('400s more than 20 screenshots, without touching the model', async () => {
    const res = await POST(post({ images: Array.from({ length: 21 }, () => png) }), ctx('app-1'))
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: 'send at most 20 images' })
    expect(runFormParse).not.toHaveBeenCalled()
    expect(updateApplication).not.toHaveBeenCalled()
  })

  it('takes 20 screenshots', async () => {
    const images = Array.from({ length: 20 }, () => png)
    expect((await POST(post({ images }), ctx('app-1'))).status).toBe(200)
    expect(runFormParse).toHaveBeenCalledWith({ text: undefined, images })
  })

  it('accepts pasted text alone, screenshots alone, and both together', async () => {
    for (const body of [{ text: 'Q1' }, { images: [png] }, { text: 'Q1', images: [png] }]) {
      expect((await POST(post(body), ctx('app-1'))).status).toBe(200)
    }
    expect(runFormParse).toHaveBeenNthCalledWith(1, { text: 'Q1', images: [] })
    expect(runFormParse).toHaveBeenNthCalledWith(2, { text: undefined, images: [png] })
    expect(runFormParse).toHaveBeenNthCalledWith(3, { text: 'Q1', images: [png] })
  })

  it('404s an application that is not there — or is not the caller’s', async () => {
    getApplication.mockResolvedValue(null)
    const res = await POST(post({ text: 'Q1' }), ctx('nope'))
    expect(res.status).toBe(404)
    expect(getApplication).toHaveBeenCalledWith('user-1', 'nope')
    expect(runFormParse).not.toHaveBeenCalled()
    expect(updateApplication).not.toHaveBeenCalled()
  })

  it('401s before reading the record or calling the model', async () => {
    requireUser.mockResolvedValue(new Response('{"error":"unauthenticated"}', { status: 401 }))
    expect((await POST(post({ text: 'Q1' }), ctx('app-1'))).status).toBe(401)
    expect(getApplication).not.toHaveBeenCalled()
    expect(runFormParse).not.toHaveBeenCalled()
  })

  it('400s an append flag that is not a boolean, without touching the model', async () => {
    for (const bad of ['yes', 1, null, {}]) {
      expect((await POST(post({ text: 'Q1', append: bad }), ctx('app-1'))).status).toBe(400)
    }
    expect(runFormParse).not.toHaveBeenCalled()
    expect(updateApplication).not.toHaveBeenCalled()
  })
})

describe('POST .../questions/parse — when the model fails', () => {
  // Not a 500, whose logged `cause` chain carries the SDK's error and a fragment of the answer.
  it('turns a flow that failed twice into a 422 with its message, writing nothing', async () => {
    runFormParse.mockRejectedValue(new FlowOutputError('generateStructured failed after one retry (HTTP 529)'))
    const res = await POST(post({ text: 'Why us?' }), ctx('app-1'))
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toEqual({ error: 'generateStructured failed after one retry (HTTP 529)' })
    expect(updateApplication).not.toHaveBeenCalled()
  })
})

describe('POST .../questions/parse — what it writes', () => {
  it('stores each parsed question as a pending one with nothing asked of the human yet', async () => {
    const res = await POST(post({ text: 'Q1' }), ctx('app-1'))
    expect(res.status).toBe(200)

    const [uid, id] = updateApplication.mock.calls[0]
    expect(uid).toBe('user-1')
    expect(id).toBe('app-1')
    expect(patchOf().questions).toEqual([
      {
        q: 'Why do you want to work here?',
        constraints: { limit: 500, unit: 'chars', type: 'long-text', required: true },
        askHuman: [],
        status: 'pending',
      },
      {
        q: 'Where are you based?',
        constraints: { type: 'short-text', required: false },
        askHuman: [],
        status: 'pending',
      },
    ] satisfies Question[])
  })

  it('replaces the old questions wholesale — the latest intake describes the form', async () => {
    const old: Question[] = [
      {
        q: 'A question from an earlier parse',
        constraints: { type: 'long-text', required: true },
        draft: { text: 'A draft that is about to be lost', citations: [] },
        askHuman: [{ question: 'Which office?', why: 'not in the profile' }],
        status: 'drafted',
      },
    ]
    getApplication.mockResolvedValue(application({ questions: old }))

    await POST(post({ text: 'Q1' }), ctx('app-1'))
    const questions = patchOf().questions as Question[]
    expect(questions).toHaveLength(2)
    expect(questions.map((q) => q.q)).not.toContain('A question from an earlier parse')
  })

  it('leaves a scope a human settled while the model was still reading', async () => {
    // The read that guards the write is the one taken AFTER the flow: the model call takes
    // seconds, and a PATCH landing in that window is a decision a human just made.
    getApplication
      .mockResolvedValueOnce(application())
      .mockResolvedValueOnce(application({ parsed: { ...parsed, scope: 'per-profile' } }))

    await POST(post({ text: 'Q1' }), ctx('app-1'))
    expect(patchOf()).not.toHaveProperty('parsed')
    expect(patchOf().questions).toHaveLength(2)

    const body = (await (await POST(post({ text: 'Q1' }), ctx('app-1'))).json()) as Application
    expect(body.parsed?.scope).toBe('per-application')
  })

  it('404s without writing when the application is deleted while the model reads', async () => {
    getApplication.mockResolvedValueOnce(application()).mockResolvedValueOnce(null)
    const res = await POST(post({ text: 'Q1' }), ctx('app-1'))
    expect(res.status).toBe(404)
    expect(runFormParse).toHaveBeenCalled()
    expect(updateApplication).not.toHaveBeenCalled()
  })

  it('answers an unknown scope from the form, keeping the rest of the parsed posting', async () => {
    await POST(post({ text: 'Q1' }), ctx('app-1'))
    expect(patchOf().parsed).toEqual({ ...parsed, scope: 'per-application' })
  })

  it('leaves a scope the posting already settled alone', async () => {
    getApplication.mockResolvedValue(application({ parsed: { ...parsed, scope: 'per-profile' } }))
    await POST(post({ text: 'Q1' }), ctx('app-1'))
    expect(patchOf()).not.toHaveProperty('parsed')
    expect(patchOf().questions).toBeDefined()
  })

  it('writes no parsed field at all when the application has none', async () => {
    getApplication.mockResolvedValue(application({ parsed: undefined }))
    await POST(post({ text: 'Q1' }), ctx('app-1'))
    expect(patchOf()).not.toHaveProperty('parsed')
  })

  it('returns the updated application', async () => {
    const res = await POST(post({ text: 'Q1' }), ctx('app-1'))
    const body = (await res.json()) as Application
    expect(body.id).toBe('app-1')
    expect(body.questions).toHaveLength(2)
    expect(body.questions[0].status).toBe('pending')
    expect(body.parsed?.scope).toBe('per-application')
    expect(body.company).toBe('TRM Labs')
  })
})

// The other way a form's questions arrive: the form asked something the first parse missed, and
// the answer is one more intake rather than a re-parse that would take every draft with it.
describe('POST .../questions/parse — appending', () => {
  const answered: Question[] = [
    {
      q: 'Self-introduction',
      constraints: { type: 'long-text', required: true, limit: 150, unit: 'words' },
      draft: { text: 'I built a payments platform.', citations: [] },
      askHuman: [],
      story: 'The billing job double-charged 40 accounts.',
      final: 'I built a payments platform, end to end.',
      status: 'final',
    },
    {
      q: 'Where are you based?',
      constraints: { type: 'short-text', required: false },
      askHuman: [],
      status: 'pending',
    },
  ]

  it('keeps the answered questions first and in order, with everything written on them', async () => {
    getApplication.mockResolvedValue(application({ questions: answered }))

    await POST(post({ text: 'Q1', append: true }), ctx('app-1'))
    const questions = patchOf().questions as Question[]
    expect(questions).toHaveLength(4)
    // Carried through by reference: the draft, the final and the story are all still there.
    expect(questions[0]).toBe(answered[0])
    expect(questions[1]).toBe(answered[1])
    expect(questions.slice(2).map((q) => q.q)).toEqual([
      'Why do you want to work here?',
      'Where are you based?',
    ])
    expect(questions.slice(2).every((q) => q.status === 'pending' && q.askHuman.length === 0)).toBe(
      true,
    )
  })

  it('appends onto the read taken AFTER the model, so a question added in that window survives', async () => {
    const late: Question = {
      q: 'A question added while the model was reading',
      constraints: { type: 'long-text', required: false },
      askHuman: [],
      status: 'pending',
    }
    getApplication
      .mockResolvedValueOnce(application({ questions: answered }))
      .mockResolvedValueOnce(application({ questions: [...answered, late] }))

    await POST(post({ text: 'Q1', append: true }), ctx('app-1'))
    const questions = patchOf().questions as Question[]
    expect(questions).toHaveLength(5)
    expect(questions[2]).toBe(late)
  })

  it('replaces wholesale when append is false, and when it is not sent at all', async () => {
    for (const body of [{ text: 'Q1', append: false }, { text: 'Q1' }]) {
      updateApplication.mockClear()
      getApplication.mockResolvedValue(application({ questions: answered }))
      await POST(post(body), ctx('app-1'))
      const questions = updateApplication.mock.calls[0][2].questions as Question[]
      expect(questions).toHaveLength(2)
      expect(questions.map((q) => q.q)).not.toContain('Self-introduction')
    }
  })

  it('returns the appended list it wrote', async () => {
    getApplication.mockResolvedValue(application({ questions: answered }))
    const res = await POST(post({ text: 'Q1', append: true }), ctx('app-1'))
    const body = (await res.json()) as Application
    expect(body.questions).toEqual(patchOf().questions)
    expect(body.questions).toHaveLength(4)
  })

  it('answers an unknown scope from the form in append mode too', async () => {
    getApplication.mockResolvedValue(application({ questions: answered }))
    await POST(post({ text: 'Q1', append: true }), ctx('app-1'))
    expect(patchOf().parsed).toEqual({ ...parsed, scope: 'per-application' })
  })
})

describe('POST .../questions/parse — the cover letter', () => {
  const letter: Question = {
    ...newCoverLetter('Tom Candidate', 'tom@x.test'),
    draft: { text: 'Dear Dana Wu,\n\nI built a ledger.\n\nSincerely,\nTom Candidate', citations: [] },
    status: 'drafted',
  }

  const withLetter = (): Question[] => [
    {
      q: 'Self-introduction',
      constraints: { type: 'long-text', required: true },
      askHuman: [],
      status: 'pending',
    },
    {
      q: 'Where are you based?',
      constraints: { type: 'short-text', required: false },
      askHuman: [],
      status: 'pending',
    },
    letter,
  ]

  it('carries the letter through a replace, after the questions the form actually asks', async () => {
    getApplication.mockResolvedValue(application({ questions: withLetter() }))

    await POST(post({ text: 'Q1' }), ctx('app-1'))
    const questions = patchOf().questions as Question[]
    expect(questions).toHaveLength(3)
    expect(questions.slice(0, 2).map((q) => q.q)).toEqual([
      'Why do you want to work here?',
      'Where are you based?',
    ])
    // By reference: the draft it already carries is not something a re-parse of the form gets to
    // throw away, because the form never asked for it.
    expect(questions[2]).toBe(letter)
  })

  it('leaves the letter where it was on an append', async () => {
    getApplication.mockResolvedValue(application({ questions: withLetter() }))

    await POST(post({ text: 'Q1', append: true }), ctx('app-1'))
    const questions = patchOf().questions as Question[]
    expect(questions).toHaveLength(5)
    expect(questions[2]).toBe(letter)
  })
})
