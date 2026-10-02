// Adapted from di-sukharev/vibe.
import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'

import type { ChainAdapter } from './chains/adapter'
import type { EvmNetwork } from './chains/networks'
import type { DbClient } from './db'
import { createMerchantApi, type MerchantApiOptions } from './api/routes'
import { createCheckoutPage } from './checkout/static'
import { createCheckoutRoutes, type CheckoutOptions } from './checkout/routes'
import { createInternalMandateRoutes } from './http/mandates'
import { createReadinessProbe } from './http/readiness'

type CreateAppOptions = {
  prisma: Pick<DbClient, '$queryRaw'>
  chains?: Map<string, { adapter: ChainAdapter; network: EvmNetwork }>
  /** Internal routes have no authentication; they exist only while the server is loopback-bound. */
  exposeInternal?: boolean
  /** The signed merchant API at /v1; absent when no secrets key is configured. */
  merchantApi?: MerchantApiOptions
  /** The payer's checkout API at /checkout (stage 5a); public, no API key. */
  checkout?: CheckoutOptions
  /** The built checkout page (checkout/dist), served at /m/{token}. */
  checkoutPage?: { dir: string }
}

export function isLoopbackHost(host: string) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

export function createApp({ prisma, chains = new Map(), exposeInternal = false, merchantApi, checkout, checkoutPage }: CreateAppOptions) {
  const app = new Hono()

  // The checkout page sets its own frame and script rules (checkout/static.ts): Telegram shows it in
  // a frame on web.telegram.org, which SAMEORIGIN would forbid.
  app.use('*', async (c, next) => (new URL(c.req.url).pathname.startsWith('/m/') ? next() : secureHeaders()(c, next)))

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

  if (merchantApi) app.route('/v1', createMerchantApi(merchantApi))
  if (checkout) app.route('/checkout', createCheckoutRoutes(checkout))
  if (checkoutPage) app.route('/m', createCheckoutPage(checkoutPage))

  if (exposeInternal) {
    // Security review stage 3, #9: a proxy next to the backend, or a page that rebinds its domain
    // to 127.0.0.1, must not reach these routes. Only requests addressed to the loopback name pass.
    app.use('/internal/*', async (c, next) => {
      // Bun builds the request URL from the Host header, so this is the name the client asked for.
      const host = new URL(c.req.url).hostname.replace(/^\[|\]$/g, '')
      if (!isLoopbackHost(host)) return c.json({ error: { code: 'FORBIDDEN', message: 'Internal routes answer loopback hosts only' } }, 403)
      await next()
    })
    app.route('/internal/chain/mandates', createInternalMandateRoutes(chains))
  }

  app.notFound((c) => c.json({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404))
  app.onError((error, c) => {
    console.error(error)
    return c.json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } }, 500)
  })

  return app
}
