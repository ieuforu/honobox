import { beforeEach, describe, it, expect, vi } from 'vitest'
import { Hono } from 'hono'
import { chatRoutes } from '../chat.js'
import type { Variables } from '../../types/index.js'
import { ProviderRequestError } from '../../providers/errors.js'
import { modelCircuitBreaker } from '../../lib/circuit-breaker.js'

const mocks = vi.hoisted(() => ({
  createProvider: vi.fn(),
  getModelConfig: vi.fn(),
  addRequestLog: vi.fn(),
}))

const successfulProvider = () => ({
  chatCompletion: vi.fn().mockResolvedValue({
    id: 'test-id',
    object: 'chat.completion',
    created: Date.now(),
    model: 'test-model',
    choices: [
      { index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }),
  chatCompletionStream: vi.fn().mockImplementation(async function* () {
    yield {
      id: 'test-id',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model: 'test-model',
      choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }],
    }
  }),
})

// Mock dependencies
vi.mock('../../providers/index.js', () => ({
  createProvider: mocks.createProvider,
}))

vi.mock('../../middlewares/rate-limit.js', () => ({
  rateLimitMiddleware: async (_c: any, next: any) => await next(),
}))

vi.mock('../models.js', () => ({
  getModelConfig: mocks.getModelConfig,
}))

vi.mock('../../lib/request-store.js', () => ({
  addRequestLog: mocks.addRequestLog,
  getStats: vi.fn().mockReturnValue({
    totalRequests: 0,
    totalTokens: 0,
    avgLatencyMs: 0,
    errorRate: 0,
    byModel: {},
  }),
}))

vi.mock('../../lib/event-bus.js', () => ({
  eventBus: { emit: vi.fn(), on: vi.fn() },
}))

vi.mock('../../db/index.js', () => ({
  db: {
    insert: () => ({ values: () => Promise.resolve() }),
    select: () => ({
      from: () => ({
        where: () => {
          const rows = [
            {
              id: '1',
              name: 'Test Model',
              provider: 'openai',
              modelId: 'test-model',
              baseUrl: 'https://api.openai.com/v1',
              apiKeyEncrypted: 'encrypted',
              maxTokens: null,
              enabled: true,
              createdAt: new Date(),
            },
          ]
          return {
            limit: () => Promise.resolve(rows),
          }
        },
      }),
    }),
  },
}))

vi.mock('../../db/schema/index.js', () => ({
  llmRequests: {},
  models: {},
}))

describe('chat routes', () => {
  const modelConfig = (id: string, fallbackModelId?: string) => ({
    id,
    name: id,
    provider: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-test',
    fallbackModelId,
    enabled: true,
  })

  const app = new Hono<{ Variables: Variables }>()
  app.use('*', async (c, next) => {
    c.set('requestId', 'test-request-id')
    c.set('traceId', 'test-trace-id')
    await next()
  })
  app.route('/v1/chat', chatRoutes)

  beforeEach(() => {
    modelCircuitBreaker.reset()
    vi.useRealTimers()
    mocks.createProvider.mockReset()
    mocks.createProvider.mockImplementation(() => successfulProvider())
    mocks.getModelConfig.mockReset()
    mocks.getModelConfig.mockImplementation((id: string) => Promise.resolve(modelConfig(id)))
    mocks.addRequestLog.mockReset()
  })

  it('GET /v1/chat/models should return models', async () => {
    const res = await app.request('/v1/chat/models')
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.data).toBeInstanceOf(Array)
  })

  it('POST /v1/chat/completions should return completion', async () => {
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    expect(res.status).toBe(200)
    const data = await res.json()
    expect(data.choices).toBeDefined()
  })

  it('POST /v1/chat/completions should succeed with zero tokens when upstream omits usage', async () => {
    mocks.createProvider.mockImplementation(() => ({
      ...successfulProvider(),
      chatCompletion: vi.fn().mockResolvedValue({
        id: 'no-usage-id',
        object: 'chat.completion',
        created: Date.now(),
        model: 'test-model',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' },
        ],
      }),
    }))

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })

    expect(res.status).toBe(200)
    expect(mocks.addRequestLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        statusCode: 200,
        promptTokens: 0,
        completionTokens: 0,
      }),
    )
  })

  it('extracts token usage from streaming completion chunks', async () => {
    mocks.createProvider.mockImplementation(() => ({
      ...successfulProvider(),
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield {
          id: 'stream-1',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'test-model',
          choices: [{ index: 0, delta: { content: 'Hi' }, finish_reason: null }],
        }
        yield {
          id: 'stream-1',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'test-model',
          choices: [],
          usage: { prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 },
        }
      }),
    }))

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'test-model',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    await res.text()

    expect(mocks.addRequestLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        statusCode: 200,
        promptTokens: 18,
        completionTokens: 7,
      }),
    )
  })

  it('releases a half-open circuit probe when non-streaming probe aborts or throws non-retryable 400', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    // Trip the circuit breaker (default failureThreshold = 3)
    modelCircuitBreaker.recordFailure('probe-model')
    modelCircuitBreaker.recordFailure('probe-model')
    modelCircuitBreaker.recordFailure('probe-model')
    expect(modelCircuitBreaker.getState('probe-model')).toBe('open')

    // Advance past 30s cooldown -> half-open
    vi.advanceTimersByTime(30_001)
    expect(modelCircuitBreaker.getState('probe-model')).toBe('half-open')

    // First half-open probe aborts (client disconnect)
    mocks.createProvider.mockImplementationOnce(() => ({
      ...successfulProvider(),
      chatCompletion: vi
        .fn()
        .mockRejectedValue(new DOMException('client disconnected', 'AbortError')),
    }))

    await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'probe-model',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })

    // Second half-open probe fails with non-retryable 422
    mocks.createProvider.mockImplementationOnce(() => ({
      ...successfulProvider(),
      chatCompletion: vi
        .fn()
        .mockRejectedValue(new ProviderRequestError('openai', 422, 'invalid parameter')),
    }))

    const nonRetryableRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'probe-model',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    expect(nonRetryableRes.status).toBe(502)

    // Third probe succeeds instead of being permanently wedged at 503
    mocks.createProvider.mockImplementationOnce(() => successfulProvider())

    const recoveredRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'probe-model',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    expect(recoveredRes.status).toBe(200)
    expect(modelCircuitBreaker.getState('probe-model')).toBe('closed')
  })

  it('releases a half-open circuit probe when a streaming probe aborts', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    modelCircuitBreaker.recordFailure('stream-probe')
    modelCircuitBreaker.recordFailure('stream-probe')
    modelCircuitBreaker.recordFailure('stream-probe')
    vi.advanceTimersByTime(30_001)
    expect(modelCircuitBreaker.getState('stream-probe')).toBe('half-open')

    mocks.createProvider.mockImplementationOnce(() => ({
      ...successfulProvider(),
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield {
          id: 'partial',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'stream-probe',
          choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
        }
        throw new DOMException('client disconnected', 'AbortError')
      }),
    }))

    const abortedRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'stream-probe',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    await abortedRes.text()

    mocks.createProvider.mockImplementationOnce(() => successfulProvider())
    const nextRes = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'stream-probe',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    const nextBody = await nextRes.text()
    expect(nextBody).toContain('Hi')
    expect(nextBody).toContain('[DONE]')
    expect(modelCircuitBreaker.getState('stream-probe')).toBe('closed')
  })

  it('POST /v1/chat/completions should validate request body', async () => {
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invalid: true }),
    })
    expect(res.status).toBe(400)
  })

  it('falls back on a retryable upstream failure and records the served model', async () => {
    const primary = {
      ...successfulProvider(),
      chatCompletion: vi
        .fn()
        .mockRejectedValue(new ProviderRequestError('openai', 503, 'temporarily unavailable')),
    }
    const fallback = successfulProvider()
    mocks.getModelConfig.mockImplementation((id: string) =>
      Promise.resolve(id === 'primary' ? modelConfig('primary', 'backup') : modelConfig('backup')),
    )
    mocks.createProvider.mockImplementation((config) =>
      config.id === 'primary' ? primary : fallback,
    )

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'primary',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })

    expect(res.status).toBe(200)
    expect(primary.chatCompletion).toHaveBeenCalledOnce()
    expect(fallback.chatCompletion).toHaveBeenCalledOnce()
    expect(mocks.addRequestLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'primary', servedModel: 'backup', isFallback: true }),
    )
  })

  it('does not fall back on a non-retryable provider error', async () => {
    const primary = {
      ...successfulProvider(),
      chatCompletion: vi
        .fn()
        .mockRejectedValue(new ProviderRequestError('openai', 401, 'invalid key')),
    }
    mocks.getModelConfig.mockImplementation((id: string) =>
      Promise.resolve(id === 'primary' ? modelConfig('primary', 'backup') : modelConfig('backup')),
    )
    mocks.createProvider.mockImplementation((config) =>
      config.id === 'primary' ? primary : successfulProvider(),
    )

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'primary',
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })

    expect(res.status).toBe(502)
    expect(mocks.createProvider).toHaveBeenCalledOnce()
  })

  it('falls back only before the first streaming chunk', async () => {
    const primary = {
      ...successfulProvider(),
      chatCompletionStream: vi.fn().mockReturnValue({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.reject(new ProviderRequestError('openai', 503, 'temporarily unavailable')),
        }),
      }),
    }
    const fallback = successfulProvider()
    mocks.getModelConfig.mockImplementation((id: string) =>
      Promise.resolve(id === 'primary' ? modelConfig('primary', 'backup') : modelConfig('backup')),
    )
    mocks.createProvider.mockImplementation((config) =>
      config.id === 'primary' ? primary : fallback,
    )

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'primary',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    const body = await res.text()

    expect(body).toContain('Hi')
    expect(body).toContain('[DONE]')
    expect(fallback.chatCompletionStream).toHaveBeenCalledOnce()
    expect(mocks.addRequestLog).toHaveBeenLastCalledWith(
      expect.objectContaining({ servedModel: 'backup', isFallback: true, statusCode: 200 }),
    )
  })

  it('never mixes providers after a streaming chunk has been emitted', async () => {
    const primary = {
      ...successfulProvider(),
      chatCompletionStream: vi.fn().mockImplementation(async function* () {
        yield {
          id: 'first',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model: 'primary',
          choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
        }
        throw new ProviderRequestError('openai', 503, 'stream interrupted')
      }),
    }
    const fallback = successfulProvider()
    mocks.getModelConfig.mockImplementation((id: string) =>
      Promise.resolve(id === 'primary' ? modelConfig('primary', 'backup') : modelConfig('backup')),
    )
    mocks.createProvider.mockImplementation((config) =>
      config.id === 'primary' ? primary : fallback,
    )

    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'primary',
        stream: true,
        messages: [{ role: 'user', content: 'Hello' }],
      }),
    })
    const body = await res.text()

    expect(body).toContain('partial')
    expect(body).toContain('stream interrupted')
    expect(fallback.chatCompletionStream).not.toHaveBeenCalled()
  })
})
