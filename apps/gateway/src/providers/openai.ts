import type {
  ModelConfig,
  ModelProviderInterface,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
} from './types.js'
import { ProviderRequestError, redactSecrets } from './errors.js'

function toOpenAIStreamError(rawError: unknown, apiKey: string): ProviderRequestError {
  let status: number | undefined
  let detail: string
  if (rawError && typeof rawError === 'object') {
    const errObj = rawError as Record<string, unknown>
    const numericStatus =
      typeof errObj.status === 'number'
        ? errObj.status
        : typeof errObj.code === 'number'
          ? errObj.code
          : undefined
    if (numericStatus !== undefined && numericStatus >= 400 && numericStatus < 600) {
      status = numericStatus
    } else if (errObj.type === 'invalid_request_error') {
      status = 400
    } else if (errObj.type === 'authentication_error' || errObj.code === 'invalid_api_key') {
      status = 401
    } else if (errObj.type === 'permission_error') {
      status = 403
    } else if (errObj.type === 'not_found_error') {
      status = 404
    } else if (errObj.type === 'rate_limit_error' || errObj.code === 'rate_limit_exceeded') {
      status = 429
    }
    detail =
      typeof errObj.message === 'string' && errObj.message
        ? errObj.message
        : JSON.stringify(rawError)
  } else {
    detail = String(rawError)
  }
  return new ProviderRequestError(
    'openai',
    status,
    `OpenAI API stream error: ${redactSecrets(detail, [apiKey])}`,
  )
}

function tryParseJson(input: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(input) }
  } catch {
    return { ok: false }
  }
}

export class OpenAIProvider implements ModelProviderInterface {
  constructor(private config: ModelConfig) {}

  async chatCompletion(req: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const response = await fetch(`${this.config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        temperature: req.temperature,
        max_tokens: req.max_tokens,
        stream: false,
      }),
      redirect: 'error',
      signal: req.signal,
    })

    if (!response.ok) {
      const text = await response.text()
      throw new ProviderRequestError(
        'openai',
        response.status,
        `OpenAI API error ${response.status}: ${redactSecrets(text, [this.config.apiKey])}`,
      )
    }

    return response.json()
  }

  private fetchStream(req: ChatCompletionRequest, includeUsage: boolean): Promise<Response> {
    return fetch(`${this.config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      },
      body: JSON.stringify({
        model: req.model,
        messages: req.messages,
        temperature: req.temperature,
        max_tokens: req.max_tokens,
        stream: true,
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
      }),
      redirect: 'error',
      signal: req.signal,
    })
  }

  private interpretParsedEvent(value: unknown): ChatCompletionChunk {
    if (value && typeof value === 'object' && 'error' in value && value.error != null) {
      throw toOpenAIStreamError(value.error, this.config.apiKey)
    }
    return value as ChatCompletionChunk
  }

  async *chatCompletionStream(req: ChatCompletionRequest): AsyncGenerator<ChatCompletionChunk> {
    let response = await this.fetchStream(req, true)
    let firstErrorText: string | undefined
    if (response.status === 400) {
      firstErrorText = await response.text()
      if (/stream_options|include_usage/i.test(firstErrorText)) {
        response = await this.fetchStream(req, false)
        firstErrorText = undefined
      }
    }

    if (!response.ok) {
      const text = firstErrorText ?? (await response.text())
      throw new ProviderRequestError(
        'openai',
        response.status,
        `OpenAI API error ${response.status}: ${redactSecrets(text, [this.config.apiKey])}`,
      )
    }

    if (!response.body) {
      throw new ProviderRequestError('openai', undefined, 'OpenAI API returned no response body')
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let pendingData: string[] = []
    let streamDone = false

    const flushPending = (): ChatCompletionChunk | null => {
      if (pendingData.length === 0) return null
      const joined = pendingData.join('\n').trim()
      pendingData = []
      if (!joined) return null
      const parsed = tryParseJson(joined)
      if (!parsed.ok) return null
      return this.interpretParsedEvent(parsed.value)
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
          if (trimmedPayload === '[DONE]') {
            const flushed = flushPending()
            if (flushed) yield flushed
            return
          }

          if (pendingData.length === 0) {
            if (!trimmedPayload) continue
            const parsed = tryParseJson(trimmedPayload)
            if (parsed.ok) {
              yield this.interpretParsedEvent(parsed.value)
            } else {
              pendingData.push(payload)
            }
          } else {
            pendingData.push(payload)
            const parsed = tryParseJson(pendingData.join('\n').trim())
            if (parsed.ok) {
              pendingData = []
              yield this.interpretParsedEvent(parsed.value)
            }
          }
        }
      }

      buffer += decoder.decode()
      if (buffer.trim()) {
        const tailLine = buffer.replace(/\r$/, '')
        if (tailLine.startsWith('data:')) {
          const payload = tailLine.startsWith('data: ') ? tailLine.slice(6) : tailLine.slice(5)
          const trimmedPayload = payload.trim()
          if (trimmedPayload === '[DONE]') {
            const flushed = flushPending()
            if (flushed) yield flushed
            return
          }
          pendingData.push(payload)
        }
      }
      const flushed = flushPending()
      if (flushed) yield flushed
    } finally {
      if (!streamDone) {
        await reader
          .cancel(req.signal?.aborted ? 'downstream client disconnected' : undefined)
          .catch(() => undefined)
      }
      reader.releaseLock()
    }
  }
}
