import { serve } from '@hono/node-server'
import { config } from './config/index.js'
import { pool } from './db/index.js'
import pinoLogger from './lib/logger.js'
import app from './app.js'

const mode = config.isDev ? 'development' : 'production'
const hostname = process.env.HOST || (config.isProd ? '127.0.0.1' : '0.0.0.0')
const lines = [
  '🚀  Hono Server Started',
  '',
  `Local:   http://${hostname}:${config.port}`,
  `Mode:    ${mode}`,
  `SSE:     http://${hostname}:${config.port}/api/events`,
]

const width = 42
const pad = (s: string) => `║  ${s}${' '.repeat(Math.max(0, width - 4 - s.length))}║`

const banner = [
  '╔' + '═'.repeat(width) + '╗',
  ...lines.map((l) => pad(l)),
  '╚' + '═'.repeat(width) + '╝',
].join('\n')

const server = serve({ fetch: app.fetch, port: config.port, hostname }, () =>
  console.log('\n' + banner + '\n'),
)

let shuttingDown = false
const shutdown = (signal: string) => {
  if (shuttingDown) return
  shuttingDown = true
  pinoLogger.info({ signal }, 'Shutting down gateway server')

  const forceExitTimer = setTimeout(() => {
    process.exit(1)
  }, 10_000)
  forceExitTimer.unref()

  server.close(() => {
    void pool
      .end()
      .catch((err) => {
        pinoLogger.error({ err }, 'Failed to close database pool')
      })
      .finally(() => {
        clearTimeout(forceExitTimer)
        process.exit(0)
      })
  })
}

process.once('SIGTERM', () => shutdown('SIGTERM'))
process.once('SIGINT', () => shutdown('SIGINT'))
