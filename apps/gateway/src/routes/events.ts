import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { eventBus } from '../lib/event-bus.js'
import { getStats } from '../lib/request-store.js'

const eventsRoutes = new Hono()

// GET /api/events - SSE endpoint for real-time updates
eventsRoutes.get('/', (c) => {
  return streamSSE(c, async (stream) => {
    // Send initial stats
    const stats = getStats()
    await stream.writeSSE({
      event: 'stats:update',
      data: JSON.stringify(stats),
    })

    // Subscribe to events
    const unsub1 = eventBus.on('request:end', async (data) => {
      try {
        await stream.writeSSE({
          event: 'request:end',
          data: JSON.stringify(data),
        })
      } catch {
        // Client disconnected
      }
    })

    const unsub2 = eventBus.on('stats:update', async (data) => {
      try {
        await stream.writeSSE({
          event: 'stats:update',
          data: JSON.stringify(data),
        })
      } catch {
        // Client disconnected
      }
    })

    let cleanedUp = false
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      unsub1()
      unsub2()
    }

    // Keep connection alive
    stream.onAbort(cleanup)

    try {
      // Send heartbeat every 30 seconds
      while (!stream.aborted) {
        await stream.sleep(30000)
        if (stream.aborted) break
        await stream.writeSSE({ data: '' })
      }
    } finally {
      cleanup()
    }
  })
})

export { eventsRoutes }
