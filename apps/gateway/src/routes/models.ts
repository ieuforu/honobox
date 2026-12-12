import { isIPv4, isIPv6 } from 'node:net'
import { Hono } from 'hono'
import { z } from 'zod'
import { eq } from 'drizzle-orm'
import { config } from '../config/index.js'
import { db } from '../db/index.js'
import { models } from '../db/schema/index.js'
import { createProvider } from '../providers/index.js'
import type { ModelConfig, ModelProviderInterface } from '@ai-gateway/shared'
import type { Variables } from '../types/index.js'
import { decryptSecret, encryptSecret } from '../lib/secrets.js'

const modelRoutes = new Hono<{ Variables: Variables }>()

function isPrivateOrReservedIPv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part))
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true
  }
  const [a, b] = parts as [number, number, number, number]
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  )
}

function isPrivateOrReservedIPv6(ip: string): boolean {
  const normalized = ip.split('%')[0]?.toLowerCase() ?? ''
  if (!normalized || normalized === '::' || normalized === '::1') {
    return true
  }

  if (normalized.startsWith('::ffff:')) {
    const tail = normalized.slice('::ffff:'.length)
    if (isIPv4(tail)) {
      return isPrivateOrReservedIPv4(tail)
    }
    const hexParts = tail.split(':')
    if (hexParts.length === 2) {
      const high = Number.parseInt(hexParts[0] ?? '', 16)
      const low = Number.parseInt(hexParts[1] ?? '', 16)
      if (!Number.isNaN(high) && !Number.isNaN(low)) {
        const ipv4 = `${(high >> 8) & 0xff}.${high & 0xff}.${(low >> 8) & 0xff}.${low & 0xff}`
        return isPrivateOrReservedIPv4(ipv4)
      }
    }
    return true
  }

  const firstGroup = normalized.split(':')[0] ?? ''
  if (firstGroup) {
    const word = Number.parseInt(firstGroup, 16)
    if (!Number.isNaN(word)) {
      if ((word & 0xfe00) === 0xfc00 || (word & 0xffc0) === 0xfe80) {
        return true
      }
    }
  }

  return false
}

export function isAllowedModelBaseUrl(rawUrl: string, isProd = config.isProd): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }

  if (!isProd) {
    return true
  }

  const host = parsed.hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
  if (!host) return false

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata' ||
    host === 'instance-data' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    return false
  }

  if (isIPv4(host)) {
    return !isPrivateOrReservedIPv4(host)
  }

  if (isIPv6(host) || parsed.hostname.startsWith('[')) {
    return !isPrivateOrReservedIPv6(host)
  }

  return true
}

// GET /api/models - List all models
modelRoutes.get('/', async (c) => {
  try {
    const allModels = await db.select().from(models)
    return c.json(
      allModels.map(({ apiKeyEncrypted: _secret, ...model }) => ({
        ...model,
        apiKey: '••••••••',
      })),
    )
  } catch (err) {
    console.error('Failed to fetch models:', err)
    return c.json([])
  }
})

// POST /api/models - Create model
const createModelSchema = z.object({
  name: z.string().min(1),
  provider: z.enum(['openai', 'anthropic', 'deepseek']),
  modelId: z.string().min(1),
  baseUrl: z
    .string()
    .url()
    .refine((value) => isAllowedModelBaseUrl(value), {
      message: 'Base URL must use http/https and target a public host in production',
    }),
  apiKey: z.string().min(1),
  maxTokens: z.number().positive().nullable().default(null),
  fallbackModelId: z.string().min(1).nullable().default(null),
})

modelRoutes.post('/', async (c) => {
  const parsed = createModelSchema.safeParse(await c.req.json())
  if (!parsed.success) {
    return c.json({ error: 'Invalid request', details: parsed.error.flatten() }, 400)
  }

  try {
    const { apiKey, ...model } = parsed.data
    if (model.fallbackModelId === model.modelId) {
      return c.json({ error: 'A model cannot fall back to itself' }, 400)
    }
    if (model.fallbackModelId) {
      const fallback = await db
        .select({ id: models.id })
        .from(models)
        .where(eq(models.modelId, model.fallbackModelId))
        .limit(1)
      if (!fallback[0]) return c.json({ error: 'Fallback model not found' }, 400)
    }

    const result = await db
      .insert(models)
      .values({ ...model, apiKeyEncrypted: encryptSecret(apiKey) })
      .returning()
    const created = result[0]
    if (!created) return c.json({ error: 'Failed to create model' }, 500)
    const { apiKeyEncrypted: _secret, ...safeModel } = created
    return c.json({ ...safeModel, apiKey: '••••••••' }, 201)
  } catch (err) {
    console.error('Failed to create model:', err)
    return c.json({ error: 'Failed to create model' }, 500)
  }
})

// DELETE /api/models/:id
modelRoutes.delete('/:id', async (c) => {
  const id = c.req.param('id')
  try {
    await db.delete(models).where(eq(models.id, id))
    return c.json({ success: true })
  } catch (err) {
    console.error('Failed to delete model:', err)
    return c.json({ error: 'Failed to delete model' }, 500)
  }
})

// POST /api/models/:id/toggle
modelRoutes.post('/:id/toggle', async (c) => {
  const id = c.req.param('id')
  try {
    const model = await db.select().from(models).where(eq(models.id, id)).limit(1)
    if (!model[0]) {
      return c.json({ error: 'Model not found' }, 404)
    }

    const result = await db
      .update(models)
      .set({ enabled: !model[0].enabled })
      .where(eq(models.id, id))
      .returning()

    const updated = result[0]
    if (!updated) {
      return c.json({ error: 'Model not found' }, 404)
    }
    const { apiKeyEncrypted: _secret, ...safeModel } = updated
    return c.json({ ...safeModel, apiKey: '••••••••' })
  } catch (err) {
    console.error('Failed to toggle model:', err)
    return c.json({ error: 'Failed to toggle model' }, 500)
  }
})

// Helper: Get model config for provider
export async function getModelConfig(modelId: string): Promise<ModelConfig | null> {
  const result = await db.select().from(models).where(eq(models.modelId, modelId)).limit(1)
  const model = result[0]
  if (!model) return null
  return {
    id: model.modelId,
    name: model.name,
    provider: model.provider as ModelConfig['provider'],
    baseUrl: model.baseUrl,
    apiKey: decryptSecret(model.apiKeyEncrypted),
    maxTokens: model.maxTokens ?? undefined,
    fallbackModelId: model.fallbackModelId ?? undefined,
    enabled: model.enabled,
  }
}

// Helper: Get provider for model
export async function getProviderForModel(modelId: string): Promise<ModelProviderInterface | null> {
  const config = await getModelConfig(modelId)
  if (!config || !config.enabled) return null

  return createProvider(config)
}

export { modelRoutes }
