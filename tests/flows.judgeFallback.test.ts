import { describe, it, expect, vi } from 'vitest'
import { FlowOutputError } from '@/ai/model'
import { JUDGE_FALLBACK_MODEL, judgeWithModel } from '@/ai/flows/judgeFallback'
import { bulletNouls } from '@/ai/nouls'
import { JUDGE_FALLBACK_GAPS_SYSTEM, JUDGE_FALLBACK_SYSTEM } from '@/ai/prompts/judgeFallback'
import { answer } from './fixtures/modelAnswer'

const state = 'Line from the resume: Cut reconciliation from 4 hours to 18 minutes.'
const questions = bulletNouls()
const answers = { result: 'yes', action: 'yes', scale: 'no', 'self-description': 'yes' }

describe('judgeWithModel', () => {
  it('asks Opus at medium effort and returns one enum per id', async () => {
    const generate = vi.fn().mockResolvedValue(answer(answers))
    await expect(judgeWithModel(state, questions, generate)).resolves.toEqual(answers)
    expect(generate.mock.calls[0][0].setting).toEqual({ model: 'claude-opus-5-5', effort: 'medium' })
  })

  it('names the model the judgement will be stamped with, which is the model it asks', async () => {
    expect(JUDGE_FALLBACK_MODEL).toBe('claude-opus-5-5')
    const generate = vi.fn().mockResolvedValue(answer(answers))
    await judgeWithModel(state, questions, generate)
    expect(generate.mock.calls[0][0].setting.model).toBe(JUDGE_FALLBACK_MODEL)
  })

  it('refuses an answer that is not one of the two words', async () => {
    const generate = vi.fn().mockResolvedValue(answer({ ...answers, scale: 'maybe' }))
    await expect(judgeWithModel(state, questions, generate)).rejects.toBeInstanceOf(FlowOutputError)
  })

  it('refuses an answer that skipped a question id', async () => {
    const generate = vi.fn().mockResolvedValue(answer({ result: 'yes', action: 'yes', scale: 'no' }))
    await expect(judgeWithModel(state, questions, generate)).rejects.toBeInstanceOf(FlowOutputError)
  })

  it('drops a key it was never asked for rather than passing it on', async () => {
    const generate = vi.fn().mockResolvedValue(answer({ ...answers, invented: 'yes' }))
    await expect(judgeWithModel(state, questions, generate)).resolves.toEqual(answers)
  })

  it('sends the Diagnose prompt by default, and the one it is handed otherwise', async () => {
    // amended 2026-09-24, R34: Gaps (D6, D7b) passes JUDGE_FALLBACK_GAPS_SYSTEM.
    const generate = vi.fn().mockResolvedValue(answer(answers))
    await judgeWithModel(state, questions, generate)
    expect(generate.mock.calls[0][0].system).toBe(JUDGE_FALLBACK_SYSTEM)
    await judgeWithModel(state, questions, generate, JUDGE_FALLBACK_GAPS_SYSTEM)
    expect(generate.mock.calls[1][0].system).toBe(JUDGE_FALLBACK_GAPS_SYSTEM)
  })
})
