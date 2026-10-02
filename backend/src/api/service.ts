import type { MiddlewareHandler } from 'hono'
import { Hono } from 'hono'

import { minOnchainPeriodSeconds } from '../billing/periods'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { ApiError, sendError } from './errors'
import type { ApiEnv } from './routes'

/**
 * GET /networks (api-spec §3.5): what a merchant needs before sending a customer somewhere —
 * networks, tokens, the tariff, and whether the network takes payments right now.
 */
export function createNetworkRoutes(opts: { prisma: DbClient; networks: EvmNetwork[] }) {
  return new Hono<ApiEnv>().get('/networks', async (c) => {
    const halts = await opts.prisma.chainHalt.findMany({ where: { network: { in: opts.networks.map((n) => n.id) } } })
    return c.json({
      networks: opts.networks.map((n) => ({
        network: n.chain,
        testnet: n.testnet,
        // A halted network takes no new charges or payouts until a person clears it.
        status: halts.some((h) => h.network === n.id) ? 'paused' : 'active',
        tokens: Object.entries(n.tokens).map(([token, t]) => ({ token, decimals: t!.decimals })),
        commission_percent: (n.tariff.commissionPpm / 10_000).toString(),
        transaction_fee: (n.tariff.transactionFeeCents / 100).toFixed(2),
        min_period_seconds: minOnchainPeriodSeconds,
      })),
    })
  })
}

/**
 * Rate limits, api-spec §5: 100 requests a minute per merchant, 10 of them creating objects.
 * Fixed one-minute windows in this process's memory: enough for one API process; several
 * processes behind a balancer would need a shared store.
 */
export function rateLimit(opts: { now?: () => number; perMinute?: number; createsPerMinute?: number } = {}): MiddlewareHandler<ApiEnv> {
  const now = opts.now ?? Date.now
  const limit = opts.perMinute ?? 100
  const createLimit = opts.createsPerMinute ?? 10
  const windows = new Map<string, { start: number; all: number; creates: number }>()
  const creating = (method: string, path: string) => method === 'POST' && /\/v1\/(plans|mandates|payouts)\/?$/.test(path)

  return async (c, next) => {
    const merchantId = c.get('merchantId')
    const t = now()
    const start = t - (t % 60_000)
    let w = windows.get(merchantId)
    if (!w || w.start !== start) {
      w = { start, all: 0, creates: 0 }
      windows.set(merchantId, w)
      if (windows.size > 10_000) for (const [k, v] of windows) if (v.start !== start) windows.delete(k)
    }
    const isCreate = creating(c.req.method, new URL(c.req.url).pathname)
    const reset = Math.ceil((start + 60_000) / 1000)
    const headers = (lim: number, used: number) => {
      c.header('X-RateLimit-Limit', String(lim))
      c.header('X-RateLimit-Remaining', String(Math.max(0, lim - used)))
      c.header('X-RateLimit-Reset', String(reset))
    }
    if (w.all >= limit || (isCreate && w.creates >= createLimit)) {
      headers(isCreate ? createLimit : limit, isCreate ? w.creates : w.all)
      c.header('Retry-After', String(Math.max(1, reset - Math.floor(t / 1000))))
      return sendError(c, new ApiError(429, 'rate_limited', 'Too many requests', { retry_after_seconds: Math.max(1, reset - Math.floor(t / 1000)) }))
    }
    w.all++
    if (isCreate) w.creates++
    headers(isCreate ? createLimit : limit, isCreate ? w.creates : w.all)
    await next()
  }
}
