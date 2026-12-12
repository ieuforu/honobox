import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { eventBus } from '../lib/event-bus.js'
import { getStats } from '../lib/request-store.js'

const eventsRoutes = new Hono()

// GET /api/events - SSE endpoint for real-time updates
eventsRoutes.get('/', (c) => {
  const rawSignal = c.req.raw.signal
  return streamSSE(c, async (stream) => {
    let cleanedUp = false
    let unsub1: (() => void) | undefined
    let unsub2: (() => void) | undefined
    let wakeHeartbeat: (() => void) | undefined

    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      rawSignal.removeEventListener('abort', onRawAbort)
      unsub1?.()
      unsub2?.()
      wakeHeartbeat?.()
    }

    const onRawAbort = () => {
      cleanup()
      if (!stream.closed) {
        stream.abort()
      }
    }

    stream.onAbort(cleanup)
    if (rawSignal.aborted) {
      onRawAbort()
      return
    }
    rawSignal.addEventListener('abort', onRawAbort, { once: true })

    try {
      // Send initial stats
      const stats = getStats()
      await stream.writeSSE({
        event: 'stats:update',
        data: JSON.stringify(stats),
      })
      if (cleanedUp || stream.aborted || rawSignal.aborted) {
        return
      }

      // Subscribe to events
      unsub1 = eventBus.on('request:end', async (data) => {
        try {
          await stream.writeSSE({
            event: 'request:end',
            data: JSON.stringify(data),
          })
        } catch {
          // Client disconnected
        }
      })

      unsub2 = eventBus.on('stats:update', async (data) => {
        try {
          await stream.writeSSE({
            event: 'stats:update',
            data: JSON.stringify(data),
          })
        } catch {
          // Client disconnected
        }
      })

      // Send heartbeat every 30 seconds, waking immediately on disconnect
      while (!stream.aborted && !rawSignal.aborted && !cleanedUp) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wakeHeartbeat = undefined
            resolve()
          }, 30000)
          wakeHeartbeat = () => {
            clearTimeout(timer)
            wakeHeartbeat = undefined
            resolve()
          }
        })
        if (stream.aborted || rawSignal.aborted || cleanedUp) break
        await stream.writeSSE({ data: '' })
      }
    } finally {
      cleanup()
    }
  })
})

export { eventsRoutes }
