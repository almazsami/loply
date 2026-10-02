import { Hono } from 'hono'

import type { ChainAdapter } from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { merchantAuth, type AuthVariables } from './auth'
import { ApiError, sendError } from './errors'
import { createChargeRoutes } from './charges'
import { createMandateRoutes } from './mandates'
import { createPayoutRoutes } from './payouts'
import { createPlanRoutes } from './plans'
import type { Secrets } from './secrets'
import { createNetworkRoutes, rateLimit } from './service'
import { createWebhookRoutes } from './webhooks'

export type MerchantApiOptions = {
  prisma: DbClient
  secrets: Secrets
  /** Enabled networks; the API names them by chain (api-spec §3.1). */
  networks: EvmNetwork[]
  /** Free chain reads for live mandate state; a network without an adapter shows `onchain: null`. */
  chains?: Map<string, { adapter: ChainAdapter }>
  /** sign_url = this + token (api-spec §3.2). The checkout page itself is stage 5a. */
  checkoutBaseUrl?: string
  now?: () => number
  /** Testnet: webhooks may go to http://127.0.0.1 (a local receiver). Never on mainnet. */
  testnet?: boolean
  /** api-spec §5; tests lower or raise them. */
  rateLimits?: { perMinute?: number; createsPerMinute?: number }
}

export const defaultCheckoutBaseUrl = 'https://pay.loply.io/m/'

export type ApiEnv = { Variables: AuthVariables }

/** The merchant API, `docs/specs/api-spec.md`, mounted at /v1. Every route is signed (§2). */
export function createMerchantApi(opts: MerchantApiOptions) {
  const api = new Hono<ApiEnv>()
  api.use(merchantAuth(opts))
  api.use(rateLimit({ now: opts.now ? () => opts.now!() * 1000 : undefined, ...opts.rateLimits }))

  api.get('/ping', async (c) => {
    const merchant = await opts.prisma.merchant.findUniqueOrThrow({ where: { id: c.get('merchantId') } })
    return c.json({ ok: true, merchant_id: merchant.id, name: merchant.name })
  })

  api.route('/plans', createPlanRoutes(opts))
  api.route(
    '/mandates',
    createMandateRoutes({ ...opts, chains: opts.chains ?? new Map(), checkoutBaseUrl: opts.checkoutBaseUrl ?? defaultCheckoutBaseUrl }),
  )

  api.route('/charges', createChargeRoutes(opts))
  api.route('/', createPayoutRoutes(opts))
  api.route('/', createNetworkRoutes(opts))
  api.route('/webhooks', createWebhookRoutes({ ...opts, testnet: opts.testnet ?? false }))

  api.onError((error, c) => {
    if (error instanceof ApiError) return sendError(c, error)
    // Our own text only: a database error can quote an address or an amount (CLAUDE.md §4).
    console.error(JSON.stringify({ service: 'api', error: error instanceof Error ? error.name : 'unknown' }))
    return c.json({ error: { code: 'internal_error', message: 'Unexpected server error' } }, 500)
  })
  api.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404))
  return api
}
