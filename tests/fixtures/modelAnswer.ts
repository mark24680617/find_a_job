/**
 * A model's answer as the injected call returns it, for tests that hand a flow a fake
 * `StructuredCall`. The model and the usage are fixed so a test names only the output it is
 * about; `over` replaces either when that is what the test is about.
 */
import type { ModelResponse } from '@/ai/model'

export function answer(output: unknown, over?: Partial<ModelResponse>): ModelResponse {
  return {
    output,
    model: 'claude-opus-5-5',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...over,
  }
}
