// Adapted from di-sukharev/vibe.
import { createApp } from './app'
import { createBackendRuntime } from './runtime'
import { shutdownBackend } from './shutdown'

const runtime = createBackendRuntime()
const app = createApp({ prisma: runtime.prisma })

const server = Bun.serve({
  hostname: runtime.env.HOST,
  port: runtime.env.PORT,
  fetch: app.fetch,
})

console.log(`Backend listening on ${server.url}`)

let shuttingDown = false

async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`Backend received ${signal}; shutting down`)
  await shutdownBackend(server, runtime, runtime.env.SHUTDOWN_GRACE_SECONDS * 1000)
  // Explicit: under `bun --watch` the file watcher would otherwise keep the process alive.
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
