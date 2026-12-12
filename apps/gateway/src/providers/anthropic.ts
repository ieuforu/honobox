import type {
  ModelConfig,
  ModelProviderInterface,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
} from './types.js'
import { ProviderRequestError, redactSecrets } from './errors.js'

function toAnthropicStreamError(rawError: unknown, apiKey: string): ProviderRequestError {
  let status: number | undefined
  let detail: string
  if (rawError && typeof rawError === 'object') {
    const errObj = rawError as Record<string, unknown>
    const errType = typeof errObj.type === 'string' ? errObj.type : ''
    switch (errType) {
      case 'invalid_request_error':
        status = 400
        break
      case 'authentication_error':
        status = 401
        break
      case 'permission_error':
        status = 403
        break
      case 'not_found_error':
        status = 404
        break
      case 'request_too_large':
        status = 413
        break
      case 'rate_limit_error':
        status = 429
        break
      case 'api_error':
        status = 500
        break
      case 'overloaded_error':
        status = 529
        break
    }
    detail =
      typeof errObj.message === 'string' && errObj.message
        ? errObj.message
        : JSON.stringify(rawError)
  } else {
    detail = String(rawError)
  }
  return new ProviderRequestError(
    'anthropic',
    status,
    `Anthropic API stream error: ${redactSecrets(detail, [apiKey])}`,
  )
}

function tryParseJson(input: string): { ok: true; value: Record<string, any> } | { ok: false } {
  try {
    const parsed = JSON.parse(input)
    if (parsed && typeof parsed === 'object') {
      return { ok: true, value: parsed as Record<string, any> }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

export class AnthropicProvider implements ModelProviderInterface {
  constructor(private config: ModelConfig) {}

  async chatCompletion(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const { system, messages } = this.extractSystemMessage(req.messages)

    const response = await fetch(`${this.config.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.max_tokens ?? 4096,
        system,
        messages,
        stream: false,
      }),
      redirect: 'error',
      signal: req.signal,
    })

    if (!response.ok) {
      const text = await response.text()
      throw new ProviderRequestError(
        'anthropic',
        response.status,
        `Anthropic API error ${response.status}: ${redactSecrets(text, [this.config.apiKey])}`,
      )
    }

    const data = await response.json()
    const promptTokens = data.usage?.input_tokens ?? 0
    const completionTokens = data.usage?.output_tokens ?? 0

    // Convert Anthropic response to OpenAI format
    return {
      id: data.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: data.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: data.content?.[0]?.text ?? '' },
          finish_reason: data.stop_reason === 'end_turn' ? 'stop' : data.stop_reason,
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: promptTokens + completionTokens,
      },
    }
  }

  async *chatCompletionStream(req: ChatCompletionRequest): AsyncGenerator<ChatCompletionChunk> {
    const { system, messages } = this.extractSystemMessage(req.messages)

    const response = await fetch(`${this.config.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.config.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: req.model,
        max_tokens: req.max_tokens ?? 4096,
        system,
        messages,
        stream: true,
      }),
      redirect: 'error',
      signal: req.signal,
    })

    if (!response.ok) {
      const text = await response.text()
      throw new ProviderRequestError(
        'anthropic',
        response.status,
        `Anthropic API error ${response.status}: ${redactSecrets(text, [this.config.apiKey])}`,
      )
    }

    if (!response.body) {
      throw new ProviderRequestError(
        'anthropic',
        undefined,
        'Anthropic API returned no response body',
      )
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let pendingData: string[] = []
    let streamDone = false
    let requestId = `anthropic-${Date.now()}`
    let inputTokens = 0
    let outputTokens = 0
    let hasUsage = false
    let emittedStop = false

    const handleEvent = (event: Record<string, any>): ChatCompletionChunk | null => {
      if (event.type === 'error') {
        throw toAnthropicStreamError(event.error ?? event, this.config.apiKey)
      }

      if (event.type === 'message_start') {
        if (typeof event.message?.id === 'string' && event.message.id) {
          requestId = event.message.id
        }
        if (typeof event.message?.usage?.input_tokens === 'number') {
          inputTokens = event.message.usage.input_tokens
          hasUsage = true
        }
        if (typeof event.message?.usage?.output_tokens === 'number') {
          outputTokens = event.message.usage.output_tokens
          hasUsage = true
        }
      } else if (event.type === 'message_delta') {
        if (typeof event.usage?.input_tokens === 'number') {
          inputTokens = event.usage.input_tokens
          hasUsage = true
        }
        if (typeof event.usage?.output_tokens === 'number') {
          outputTokens = event.usage.output_tokens
          hasUsage = true
        }
      } else if (event.type === 'content_block_delta') {
        return {
          id: requestId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: req.model,
          choices: [
            {
              index: 0,
              delta: { content: event.delta?.text ?? '' },
              finish_reason: null,
            },
          ],
        }
      } else if (event.type === 'message_stop') {
        emittedStop = true
        return {
          id: requestId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: req.model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: 'stop',
            },
          ],
          ...(hasUsage
            ? {
                usage: {
                  prompt_tokens: inputTokens,
                  completion_tokens: outputTokens,
                  total_tokens: inputTokens + outputTokens,
                },
              }
            : {}),
        }
      }
      return null
    }

    const flushPending = (): ChatCompletionChunk | null => {
      if (pendingData.length === 0) return null
      const joined = pendingData.join('\n').trim()
      pendingData = []
      if (!joined) return null
      const parsed = tryParseJson(joined)
      if (!parsed.ok) return null
      return handleEvent(parsed.value)
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) {
          streamDone = true
          break
        }

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, '')
          if (line === '') {
            const flushed = flushPending()
            if (flushed) yield flushed
            continue
          }
          if (!line.startsWith('data:')) continue

          const payload = line.startsWith('data: ') ? line.slice(6) : line.slice(5)
          const trimmedPayload = payload.trim()
          if (pendingData.length === 0) {
            if (!trimmedPayload) continue
            const parsed = tryParseJson(trimmedPayload)
            if (parsed.ok) {
              const chunk = handleEvent(parsed.value)
              if (chunk) yield chunk
            } else {
              pendingData.push(payload)
            }
          } else {
            pendingData.push(payload)
            const parsed = tryParseJson(pendingData.join('\n').trim())
            if (parsed.ok) {
              pendingData = []
              const chunk = handleEvent(parsed.value)
              if (chunk) yield chunk
            }
          }
        }
      }

      buffer += decoder.decode()
      if (buffer.trim()) {
        const tailLine = buffer.replace(/\r$/, '')
        if (tailLine.startsWith('data:')) {
          const payload = tailLine.startsWith('data: ') ? tailLine.slice(6) : tailLine.slice(5)
          pendingData.push(payload)
        }
      }
      const flushed = flushPending()
      if (flushed) yield flushed

      if (hasUsage && !emittedStop) {
        yield {
          id: requestId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: req.model,
          choices: [],
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
        }
      }
    } finally {
      if (!streamDone) {
        await reader
          .cancel(req.signal?.aborted ? 'downstream client disconnected' : undefined)
          .catch(() => undefined)
      }
      reader.releaseLock()
    }
  }

  private extractSystemMessage(messages: ChatCompletionRequest['messages']) {
    const system = messages.find((m) => m.role === 'system')?.content
    const rest = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role as 'user' | 'assistant',
        content: m.content,
      }))
    return { system, messages: rest }
  }
}
