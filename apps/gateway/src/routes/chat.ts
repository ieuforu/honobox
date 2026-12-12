import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { logLLMRequest } from '../lib/llm-logger.js'
import { addRequestLog, getStats } from '../lib/request-store.js'
import { eventBus } from '../lib/event-bus.js'
import { db } from '../db/index.js'
import { llmRequests, models } from '../db/schema/index.js'
import { createProvider } from '../providers/index.js'
import { isAbortError, isRetryableProviderError, redactSecrets } from '../providers/errors.js'
import { rateLimitMiddleware } from '../middlewares/rate-limit.js'
import type { Variables } from '../types/index.js'
import { getModelConfig } from './models.js'
import { modelCircuitBreaker } from '../lib/circuit-breaker.js'
import { recordGatewayRequest, recordUpstreamFailure } from '../lib/metrics.js'
import type { ModelConfig } from '@ai-gateway/shared'

const chatBodySchema = z.object({
  model: z.string().min(1),
  messages: z.array(
    z.object({
      role: z.enum(['system', 'user', 'assistant']),
      content: z.string(),
    }),
  ),
  stream: z.boolean().optional().default(false),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().positive().optional(),
})

const chatRoutes = new Hono<{ Variables: Variables }>()

class CircuitOpenError extends Error {
  constructor(modelId: string) {
    super(`Model temporarily unavailable: ${modelId}`)
    this.name = 'CircuitOpenError'
  }
}

async function getModelAttempts(primary: ModelConfig): Promise<ModelConfig[]> {
  if (!primary.fallbackModelId) return [primary]

  const fallback = await getModelConfig(primary.fallbackModelId)
  if (!fallback?.enabled || fallback.id === primary.id) return [primary]
  return [primary, fallback]
}

// Apply rate limiting
chatRoutes.use('/completions', rateLimitMiddleware)

// GET /v1/chat/models - List available models from database
chatRoutes.get('/models', async (c) => {
  try {
    const dbModels = await db.select().from(models).where(eq(models.enabled, true)).limit(1000)
    return c.json({
      data: dbModels.map((m) => ({
        id: m.modelId,
        object: 'model',
        created: Math.floor(new Date(m.createdAt).getTime() / 1000),
        owned_by: m.provider,
      })),
    })
  } catch (err) {
    console.error('Failed to fetch models:', err)
    return c.json({ data: [] })
  }
})

// POST /v1/chat/completions - OpenAI-compatible chat completion
chatRoutes.post('/completions', async (c) => {
  const requestId = c.get('requestId')
  const traceId = c.get('traceId')

  // Parse and validate request
  const parsed = chatBodySchema.safeParse(await c.req.json())
  if (!parsed.success) {
    return c.json(
      {
        error: {
          message: 'Invalid request',
          type: 'invalid_request_error',
          details: parsed.error.flatten(),
        },
      },
      400,
    )
  }

  const body = parsed.data
  const start = performance.now()
  let statusCode = 200
  let promptTokens = 0
  let completionTokens = 0
  let errorMsg: string | undefined
  let servedModel = body.model
  let isFallback = false
  let finalizeInOuterScope = true
  let finalized = false
  let attemptedSecrets: string[] = []

  const finalizeRequest = async () => {
    if (finalized) return
    finalized = true
    const latencyMs = Math.round(performance.now() - start)

    recordGatewayRequest({ servedModel, statusCode, isFallback, latencyMs })

    addRequestLog({
      id: requestId,
      traceId,
      requestId,
      model: body.model,
      servedModel,
      isFallback,
      latencyMs,
      statusCode,
      promptTokens,
      completionTokens,
      error: errorMsg ?? null,
      timestamp: new Date().toISOString(),
    })

    eventBus.emit('request:end', {
      id: requestId,
      requestId,
      model: servedModel,
      timestamp: new Date().toISOString(),
      latencyMs,
      statusCode,
      totalTokens: promptTokens + completionTokens,
      status: statusCode < 400 ? 'success' : 'error',
    })
    eventBus.emit('stats:update', getStats())

    await db
      .insert(llmRequests)
      .values({
        traceId,
        requestId,
        model: body.model,
        servedModel,
        isFallback,
        latencyMs,
        statusCode,
        promptTokens,
        completionTokens,
        error: errorMsg ?? null,
      })
      .catch((err) => {
        console.error('Failed to log request:', err)
      })

    logLLMRequest({
      traceId,
      model: body.model,
      servedModel,
      latencyMs,
      statusCode,
      isFallback,
      promptTokens,
      completionTokens,
      error: errorMsg,
    })
  }

  try {
    const modelConfig = await getModelConfig(body.model)
    if (!modelConfig) {
      statusCode = 404
      return c.json(
        {
          error: {
            message: `Model not found: ${body.model}`,
            type: 'invalid_request_error',
          },
        },
        404,
      )
    }

    if (!modelConfig.enabled) {
      statusCode = 400
      return c.json(
        {
          error: {
            message: `Model is disabled: ${body.model}`,
            type: 'invalid_request_error',
          },
        },
        400,
      )
    }

    const attempts = await getModelAttempts(modelConfig)
    attemptedSecrets = attempts.map((item) => item.apiKey)

    if (body.stream) {
      // The stream owns request finalization; the outer handler returns as soon
      // as the Response is created, not when the upstream stream finishes.
      finalizeInOuterScope = false
      const rawSignal = c.req.raw.signal
      return streamSSE(c, async (stream) => {
        const abortController = new AbortController()
        const onRawAbort = () => {
          abortController.abort()
          if (!stream.closed) {
            stream.abort()
          }
        }
        stream.onAbort(() => {
          abortController.abort()
        })
        if (rawSignal.aborted) {
          onRawAbort()
        } else {
          rawSignal.addEventListener('abort', onRawAbort, { once: true })
        }

        try {
          if (abortController.signal.aborted || stream.aborted) {
            throw new DOMException('Downstream client disconnected', 'AbortError')
          }

          let completed = false
          let emittedChunk = false
          let lastError: unknown

          for (const [index, config] of attempts.entries()) {
            if (abortController.signal.aborted || stream.aborted) {
              throw new DOMException('Downstream client disconnected', 'AbortError')
            }
            const hasFallback = index < attempts.length - 1
            servedModel = config.id
            isFallback = index > 0
            const attempt = modelCircuitBreaker.beginAttempt(config.id)
            if (!attempt.allowed) {
              lastError = new CircuitOpenError(config.id)
              if (hasFallback && !emittedChunk) {
                continue
              }
              throw lastError
            }

            let settledCircuit = false
            promptTokens = 0
            completionTokens = 0
            try {
              const provider = createProvider(config)
              const generator = provider.chatCompletionStream({
                model: config.id,
                messages: body.messages,
                stream: true,
                temperature: body.temperature,
                max_tokens: body.max_tokens,
                signal: abortController.signal,
              })

              for await (const chunk of generator) {
                if (abortController.signal.aborted || stream.aborted) {
                  throw new DOMException('Downstream client disconnected', 'AbortError')
                }
                if (chunk.usage) {
                  if (typeof chunk.usage.prompt_tokens === 'number') {
                    promptTokens = chunk.usage.prompt_tokens
                  }
                  if (typeof chunk.usage.completion_tokens === 'number') {
                    completionTokens = chunk.usage.completion_tokens
                  }
                }
                emittedChunk = true
                await stream.writeSSE({ data: JSON.stringify(chunk) })
              }

              modelCircuitBreaker.recordSuccess(config.id, attempt)
              settledCircuit = true
              completed = true
              break
            } catch (err) {
              lastError = err
              if (isRetryableProviderError(err)) {
                modelCircuitBreaker.recordFailure(config.id, attempt)
                settledCircuit = true
                recordUpstreamFailure(config.id, 'retryable')
              }
              if (
                isAbortError(err) ||
                emittedChunk ||
                !hasFallback ||
                !isRetryableProviderError(err)
              ) {
                throw err
              }
            } finally {
              if (!settledCircuit) {
                modelCircuitBreaker.releaseProbe(config.id, attempt)
              }
            }
          }

          if (!completed) throw lastError ?? new Error('No model available')
          if (!stream.aborted) await stream.writeSSE({ data: '[DONE]' })
        } catch (err) {
          const aborted = abortController.signal.aborted || stream.aborted || isAbortError(err)
          statusCode = aborted ? 499 : err instanceof CircuitOpenError ? 503 : 502
          const rawMsg = aborted
            ? 'Downstream client disconnected'
            : err instanceof Error
              ? err.message
              : String(err)
          errorMsg = redactSecrets(rawMsg, attemptedSecrets)
          if (!stream.aborted && !rawSignal.aborted) {
            await stream.writeSSE({
              data: JSON.stringify({
                error: { message: errorMsg, type: 'server_error' },
              }),
            })
          }
        } finally {
          rawSignal.removeEventListener('abort', onRawAbort)
          await finalizeRequest()
        }
      })
    }

    // Non-streaming response: retry once on the configured fallback model, but
    // never for validation/auth failures or a cancelled downstream request.
    let response
    let lastError: unknown
    for (const [index, config] of attempts.entries()) {
      if (c.req.raw.signal.aborted) {
        throw new DOMException('Downstream client disconnected', 'AbortError')
      }
      const hasFallback = index < attempts.length - 1
      servedModel = config.id
      isFallback = index > 0
      const attempt = modelCircuitBreaker.beginAttempt(config.id)
      if (!attempt.allowed) {
        lastError = new CircuitOpenError(config.id)
        if (hasFallback) {
          continue
        }
        throw lastError
      }

      let settledCircuit = false
      try {
        response = await createProvider(config).chatCompletion({
          model: config.id,
          messages: body.messages,
          temperature: body.temperature,
          max_tokens: body.max_tokens,
          signal: c.req.raw.signal,
        })
        modelCircuitBreaker.recordSuccess(config.id, attempt)
        settledCircuit = true
        break
      } catch (err) {
        lastError = err
        if (isRetryableProviderError(err)) {
          modelCircuitBreaker.recordFailure(config.id, attempt)
          settledCircuit = true
          recordUpstreamFailure(config.id, 'retryable')
        }
        if (isAbortError(err) || !hasFallback || !isRetryableProviderError(err)) throw err
      } finally {
        if (!settledCircuit) {
          modelCircuitBreaker.releaseProbe(config.id, attempt)
        }
      }
    }
    if (!response) throw lastError ?? new Error('No model available')

    promptTokens = response.usage?.prompt_tokens ?? 0
    completionTokens = response.usage?.completion_tokens ?? 0

    return c.json(response)
  } catch (err) {
    statusCode = isAbortError(err) ? 499 : err instanceof CircuitOpenError ? 503 : 502
    const rawMsg = err instanceof Error ? err.message : String(err)
    errorMsg = redactSecrets(rawMsg, attemptedSecrets)

    return c.json(
      {
        error: {
          message: errorMsg,
          type: 'server_error',
        },
      },
      statusCode === 503 ? 503 : 502,
    )
  } finally {
    if (finalizeInOuterScope) await finalizeRequest()
  }
})

export { chatRoutes }
