// Adapted from di-sukharev/vibe.
import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'

import type { DbClient } from './db'
import { createReadinessProbe } from './http/readiness'

type CreateAppOptions = {
  prisma: Pick<DbClient, '$queryRaw'>
}

export function createApp({ prisma }: CreateAppOptions) {
  const app = new Hono()

  app.use(secureHeaders())

  app.get('/health', (c) => c.json({ status: 'ok' }))

  // One database probe per second at most, however often this is polled.
  const databaseReady = createReadinessProbe({
    check: () => prisma.$queryRaw`SELECT 1`,
    windowMs: 1_000,
  })
  app.get('/health/ready', async (c) =>
    (await databaseReady())
      ? c.json({ status: 'ok' }, 200)
      : c.json({ status: 'unavailable' }, 503),
  )

  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404))
  app.onError((error, c) => {
    console.error(error)
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } }, 500)
  })

  return app
}
