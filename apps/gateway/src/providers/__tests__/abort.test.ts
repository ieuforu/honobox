import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpenAIProvider } from '../openai.js'
import { AnthropicProvider } from '../anthropic.js'

describe('Provider security & streaming usage', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('passes the downstream AbortSignal and redirect:error to fetch', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'response',
          object: 'chat.completion',
          created: 1,
          model: 'test-model',
          choices: [],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)

    const controller = new AbortController()
    const provider = new OpenAIProvider({
      id: 'test-model',
      name: 'Test',
      provider: 'openai',
      baseUrl: 'https://provider.test/v1',
      apiKey: 'secret',
      enabled: true,
    })

    await provider.chatCompletion({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hello' }],
      signal: controller.signal,
    })

    expect(fetchMock).toHaveBeenCalledWith(
      'https://provider.test/v1/chat/completions',
      expect.objectContaining({ signal: controller.signal, redirect: 'error' }),
    )
  })

  it('requests stream_options.include_usage in OpenAI streaming and falls back if unsupported', async () => {
    const ssePayload = [
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}',
      'data: {"id":"1","object":"chat.completion.chunk","created":1,"model":"m","choices":[],"usage":{"prompt_tokens":9,"completion_tokens":3,"total_tokens":12}}',
      'data: [DONE]',
      '',
    ].join('\n')

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('Unknown parameter: stream_options', { status: 400 }))
      .mockResolvedValueOnce(
        new Response(ssePayload, { headers: { 'Content-Type': 'text/event-stream' } }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const provider = new OpenAIProvider({
      id: 'm',
      name: 'M',
      provider: 'openai',
      baseUrl: 'https://provider.test/v1',
      apiKey: 'secret',
      enabled: true,
    })

    const chunks = []
    for await (const chunk of provider.chatCompletionStream({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      chunks.push(chunk)
    }

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(JSON.parse(fetchMock.mock.calls[0]?.[1]?.body)).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    })
    expect(JSON.parse(fetchMock.mock.calls[1]?.[1]?.body)).not.toHaveProperty('stream_options')
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: 9,
      completion_tokens: 3,
      total_tokens: 12,
    })
  })

  it('extracts message_start and message_delta usage in AnthropicProvider streaming with redirect:error', async () => {
    const ssePayload = [
      'data: {"type":"message_start","message":{"id":"msg_123","usage":{"input_tokens":21,"output_tokens":1}}}',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Bonjour"}}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":14}}',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n')

    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(ssePayload, { headers: { 'Content-Type': 'text/event-stream' } }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const provider = new AnthropicProvider({
      id: 'claude',
      name: 'Claude',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'anthropic-secret',
      enabled: true,
    })

    const chunks = []
    for await (const chunk of provider.chatCompletionStream({
      model: 'claude',
      messages: [{ role: 'user', content: 'hello' }],
    })) {
      chunks.push(chunk)
    }

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.anthropic.com/v1/messages',
      expect.objectContaining({ redirect: 'error' }),
    )
    expect(chunks).toHaveLength(2)
    expect(chunks[0]?.choices[0]?.delta.content).toBe('Bonjour')
    expect(chunks[1]?.usage).toEqual({
      prompt_tokens: 21,
      completion_tokens: 14,
      total_tokens: 35,
    })
  })

  it('reassembles multi-line SSE data frames and multi-byte UTF-8 across 1-byte chunks and cancels unread streams on early exit', async () => {
    const wire = [
      'data: {"id":"chunk-utf8","object":"chat.completion.chunk","created":1,"model":"m","choices":',
      'data: [{"index":0,"delta":{"content":"你好🚀"},"finish_reason":null}]}',
      '',
      'data: {"id":"chunk-utf8","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"tail"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\r\n')
    const encoded = new TextEncoder().encode(wire)
    let cancelled = false

    const byteStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of encoded) {
          controller.enqueue(new Uint8Array([byte]))
        }
      },
      cancel() {
        cancelled = true
      },
    })

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response(byteStream, { headers: { 'Content-Type': 'text/event-stream' } }),
        ),
    )

    const provider = new OpenAIProvider({
      id: 'm',
      name: 'M',
      provider: 'openai',
      baseUrl: 'https://provider.test/v1',
      apiKey: 'sk-openai-secret',
      enabled: true,
    })

    const received: string[] = []
    for await (const chunk of provider.chatCompletionStream({
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      received.push(chunk.choices[0]?.delta.content ?? '')
      break
    }

    expect(received).toEqual(['你好🚀'])
    expect(cancelled).toBe(true)
  })

  it('surfaces in-stream SSE errors as ProviderRequestError and redacts provider API keys', async () => {
    const openaiSecret = 'sk-live-openai-secret-999'
    const anthropicSecret = 'sk-ant-secret-888'

    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(`Incorrect API key provided: ${openaiSecret}`, { status: 401 }),
        )
        .mockResolvedValueOnce(
          new Response(
            `data: {"error":{"message":"Upstream overloaded for ${openaiSecret}","code":503}}\n\n`,
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            [
              'event: error',
              `data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded key ${anthropicSecret}"}}`,
              '',
            ].join('\n'),
            { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
          ),
        ),
    )

    const openai = new OpenAIProvider({
      id: 'gpt-4o',
      name: 'GPT-4o',
      provider: 'openai',
      baseUrl: 'https://provider.test/v1',
      apiKey: openaiSecret,
      enabled: true,
    })

    await expect(
      openai.chatCompletion({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: Error) => {
      return !err.message.includes(openaiSecret) && err.message.includes('[redacted]')
    })

    await expect(async () => {
      for await (const _chunk of openai.chatCompletionStream({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    }).rejects.toSatisfy((err: any) => {
      return (
        err.name === 'ProviderRequestError' &&
        err.retryable === true &&
        err.status === 503 &&
        !err.message.includes(openaiSecret) &&
        err.message.includes('[redacted]')
      )
    })

    const anthropic = new AnthropicProvider({
      id: 'claude',
      name: 'Claude',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: anthropicSecret,
      enabled: true,
    })

    await expect(async () => {
      for await (const _chunk of anthropic.chatCompletionStream({
        model: 'claude',
        messages: [{ role: 'user', content: 'hi' }],
      })) {
        // consume
      }
    }).rejects.toSatisfy((err: any) => {
      return (
        err.name === 'ProviderRequestError' &&
        err.retryable === true &&
        err.status === 529 &&
        !err.message.includes(anthropicSecret) &&
        err.message.includes('[redacted]')
      )
    })
  })
})
