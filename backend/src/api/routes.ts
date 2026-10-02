import { Hono } from 'hono'

import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { merchantAuth, type AuthVariables } from './auth'
import { ApiError, sendError } from './errors'
import { createPlanRoutes } from './plans'
import type { Secrets } from './secrets'

export type MerchantApiOptions = {
  prisma: DbClient
  secrets: Secrets
  /** Enabled networks; the API names them by chain (api-spec §3.1). */
  networks: EvmNetwork[]
  now?: () => number
}

export type ApiEnv = { Variables: AuthVariables }

/** The merchant API, `docs/specs/api-spec.md`, mounted at /v1. Every route is signed (§2). */
export function createMerchantApi(opts: MerchantApiOptions) {
  const api = new Hono<ApiEnv>()
  api.use(merchantAuth(opts))

  api.get('/ping', async (c) => {
    const merchant = await opts.prisma.merchant.findUniqueOrThrow({ where: { id: c.get('merchantId') } })
    return c.json({ ok: true, merchant_id: merchant.id, name: merchant.name })
  })

  api.route('/plans', createPlanRoutes(opts))

  api.onError((error, c) => {
    if (error instanceof ApiError) return sendError(c, error)
    // Our own text only: a database error can quote an address or an amount (CLAUDE.md §4).
    console.error(JSON.stringify({ service: 'api', error: error instanceof Error ? error.name : 'unknown' }))
    return c.json({ error: { code: 'internal_error', message: 'Unexpected server error' } }, 500)
  })
  api.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404))
  return api
}
