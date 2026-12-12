import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'

const state = vi.hoisted(() => ({
  isProd: false,
  modelRow: {
    id: 'model-1',
    name: 'GPT-4o',
    provider: 'openai',
    modelId: 'gpt-4o',
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEncrypted: 'v1:super-secret-ciphertext',
    maxTokens: null,
    fallbackModelId: null,
    enabled: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
  },
  apiKeyRow: {
    id: 'key-1',
    name: 'Production Key',
    keyHash: 'sha256-super-secret-hash',
    keyPrefix: 'sk-abcdef1',
    teamId: 'default',
    rateLimit: 100,
    quota: null,
    enabled: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    lastUsedAt: null,
  },
  activeTable: 'models' as 'models' | 'apiKeys',
}))

const schemaRefs = vi.hoisted(() => ({
  models: { __table: 'models', id: 'models.id', modelId: 'models.modelId' },
  apiKeys: { __table: 'apiKeys', id: 'apiKeys.id' },
}))

vi.mock('../../config/index.js', () => ({
  config: {
    logLevel: 'silent',
    get isProd() {
      return state.isProd
    },
    get isDev() {
      return !state.isProd
    },
    auth: {
      adminToken: 'test-admin',
      modelEncryptionKey: 'test-encryption-key',
      demoMode: false,
    },
  },
}))

vi.mock('../../db/schema/index.js', () => schemaRefs)

vi.mock('../../db/index.js', () => ({
  db: {
    select: () => ({
      from: (table: { __table?: string }) => {
        state.activeTable = table.__table === 'apiKeys' ? 'apiKeys' : 'models'
        const rows = state.activeTable === 'apiKeys' ? [state.apiKeyRow] : [state.modelRow]
        return {
          where: () => ({
            limit: () => Promise.resolve(rows),
          }),
        }
      },
    }),
    insert: (table: { __table?: string }) => ({
      values: (values: Record<string, unknown>) => ({
        returning: () =>
          Promise.resolve([
            table.__table === 'apiKeys'
              ? { ...state.apiKeyRow, ...values }
              : { ...state.modelRow, ...values },
          ]),
      }),
    }),
    update: (table: { __table?: string }) => ({
      set: (patch: Record<string, unknown>) => ({
        where: () => ({
          returning: () =>
            Promise.resolve([
              table.__table === 'apiKeys'
                ? { ...state.apiKeyRow, ...patch }
                : { ...state.modelRow, ...patch },
            ]),
        }),
      }),
    }),
  },
}))

import { modelRoutes, isAllowedModelBaseUrl } from '../models.js'
import { apiKeyRoutes } from '../api-keys.js'
import { eventsRoutes } from '../events.js'
import { eventBus } from '../../lib/event-bus.js'
import gatewayApp from '../../app.js'

describe('control-plane route security', () => {
  const app = new Hono()
  app.route('/api/models', modelRoutes)
  app.route('/api/api-keys', apiKeyRoutes)
  app.route('/api/events', eventsRoutes)

  beforeEach(() => {
    state.isProd = false
  })

  it('strips apiKeyEncrypted and masks apiKey in POST /api/models/:id/toggle', async () => {
    const res = await app.request('/api/models/model-1/toggle', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.enabled).toBe(false)
    expect(body.apiKey).toBe('••••••••')
    expect(body).not.toHaveProperty('apiKeyEncrypted')
    expect(JSON.stringify(body)).not.toContain('super-secret-ciphertext')
  })

  it('strips keyHash and formats masked key in POST /api/api-keys/:id/toggle', async () => {
    const res = await app.request('/api/api-keys/key-1/toggle', { method: 'POST' })
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.enabled).toBe(false)
    expect(body.key).toBe('sk-abcdef1...')
    expect(body).not.toHaveProperty('keyHash')
    expect(body).not.toHaveProperty('keyPrefix')
    expect(JSON.stringify(body)).not.toContain('sha256-super-secret-hash')
  })

  it('rejects non-http(s) baseUrl schemes in all environments and SSRF hosts in production', async () => {
    expect(isAllowedModelBaseUrl('file:///etc/passwd', false)).toBe(false)
    expect(isAllowedModelBaseUrl('ftp://api.openai.com/v1', false)).toBe(false)
    expect(isAllowedModelBaseUrl('http://localhost:11434/v1', false)).toBe(true)
    expect(isAllowedModelBaseUrl('http://127.0.0.1:8080/v1', false)).toBe(true)

    for (const blocked of [
      'http://localhost:11434/v1',
      'http://127.0.0.1:8080/v1',
      'http://169.254.169.254/latest/meta-data/',
      'http://100.100.100.200/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.5/v1',
      'http://172.16.10.1/v1',
      'http://192.168.1.10/v1',
      'http://[::1]:8080/v1',
      'http://[::ffff:127.0.0.1]:8080/v1',
      'http://[fe80::1]/v1',
      'http://[fd00:ec2::254]/latest/meta-data/',
    ]) {
      expect(isAllowedModelBaseUrl(blocked, true)).toBe(false)
    }

    expect(isAllowedModelBaseUrl('https://api.openai.com/v1', true)).toBe(true)
    expect(isAllowedModelBaseUrl('https://api.deepseek.com/v1', true)).toBe(true)

    // Verify route enforcement when config.isProd is true
    state.isProd = true
    const metadataRes = await app.request('/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'SSRF Attempt',
        provider: 'openai',
        modelId: 'ssrf',
        baseUrl: 'http://169.254.169.254/latest/meta-data',
        apiKey: 'sk-test',
      }),
    })
    expect(metadataRes.status).toBe(400)

    const validProdRes = await app.request('/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'OpenAI Prod',
        provider: 'openai',
        modelId: 'gpt-4o',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
      }),
    })
    expect(validProdRes.status).toBe(201)
  })

  it('cleans up eventBus listeners when an SSE stream disconnects', async () => {
    const originalOn = eventBus.on.bind(eventBus)
    let unsubCount = 0
    const onSpy = vi.spyOn(eventBus, 'on').mockImplementation((event, handler) => {
      const unsub = originalOn(event, handler)
      return () => {
        unsubCount += 1
        unsub()
      }
    })

    const res = await app.request('/api/events')
    expect(res.status).toBe(200)

    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('stats:update')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(onSpy).toHaveBeenCalledTimes(2)

    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(unsubCount).toBe(2)
    onSpy.mockRestore()
  })

  it('cleans up eventBus listeners when Request.signal aborts before reader consumption', async () => {
    const originalOn = eventBus.on.bind(eventBus)
    let activeSubs = 0
    const onSpy = vi.spyOn(eventBus, 'on').mockImplementation((event, handler) => {
      activeSubs += 1
      const unsub = originalOn(event, handler)
      return () => {
        activeSubs -= 1
        unsub()
      }
    })

    const controller = new AbortController()
    const res = await app.request('/api/events', { signal: controller.signal })
    expect(res.status).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(activeSubs).toBe(2)

    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(activeSubs).toBe(0)
    onSpy.mockRestore()
  })

  it('omits raw internal error messages from 500 responses in production', async () => {
    gatewayApp.get('/__test_boom', () => {
      throw new Error('sensitive db connection string password=secret')
    })

    state.isProd = false
    const devRes = await gatewayApp.request('/__test_boom')
    expect(devRes.status).toBe(500)
    const devBody = await devRes.json()
    expect(devBody.message).toContain('sensitive db connection string')

    state.isProd = true
    const prodRes = await gatewayApp.request('/__test_boom')
    expect(prodRes.status).toBe(500)
    const prodBody = await prodRes.json()
    expect(prodBody).toEqual({ error: '服务器内部错误' })
    expect(JSON.stringify(prodBody)).not.toContain('sensitive db connection string')
  })
})
