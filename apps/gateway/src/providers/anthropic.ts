import type {
  ModelConfig,
  ModelProviderInterface,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
} from './types.js'
import { ProviderRequestError } from './errors.js'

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
        `Anthropic API error ${response.status}: ${text}`,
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
        `Anthropic API error ${response.status}: ${text}`,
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
    let requestId = `anthropic-${Date.now()}`
    let inputTokens = 0
    let outputTokens = 0
    let hasUsage = false
    let emittedStop = false

    const handleLine = (line: string): ChatCompletionChunk | null => {
      const trimmed = line.trim()
      if (!trimmed || !trimmed.startsWith('data:')) return null
      const jsonStr = trimmed.slice(5).trim()
      if (!jsonStr) return null

      try {
        const event = JSON.parse(jsonStr)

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
      } catch {
        // Skip invalid JSON
      }
      return null
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          const chunk = handleLine(line)
          if (chunk) yield chunk
        }
      }

      if (buffer.trim()) {
        const chunk = handleLine(buffer)
        if (chunk) yield chunk
      }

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
      if (req.signal?.aborted) {
        await reader.cancel('downstream client disconnected').catch(() => undefined)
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
