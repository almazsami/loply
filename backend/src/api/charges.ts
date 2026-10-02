import { Hono } from 'hono'

import { chargeView } from '../billing/charges'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { ApiError, badRequest, notFound } from './errors'
import type { ApiEnv } from './routes'

/** Charges, api-spec §3.3: read-only; the scheduler creates them. Plus a manual retry. */

const statuses = ['scheduled', 'processing', 'confirming', 'aml_pending', 'completed', 'failed', 'blocked', 'overdue', 'cancelled'] as const

export function createChargeRoutes(opts: { prisma: DbClient; networks: EvmNetwork[] }) {
  const { prisma, networks } = opts
  const routes = new Hono<ApiEnv>()

  async function view(id: string, merchantId: string) {
    const c = await prisma.charge.findFirst({ where: { id, merchantId }, include: { attempts: true } })
    if (!c) throw notFound('Charge')
    const m = await prisma.mandate.findUniqueOrThrow({ where: { id: c.mandateId }, include: { plan: true } })
    return chargeView(prisma, c, m, networks)
  }

  routes.get('/', async (c) => {
    const status = c.req.query('status')
    if (status !== undefined && !statuses.includes(status as (typeof statuses)[number])) throw badRequest('unknown status')
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 100)
    const rows = await prisma.charge.findMany({
      where: { merchantId: c.get('merchantId'), ...(status ? { status } : {}), ...(c.req.query('mandate_id') ? { mandateId: c.req.query('mandate_id') } : {}) },
      include: { attempts: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(c.req.query('cursor') ? { cursor: { id: c.req.query('cursor')! }, skip: 1 } : {}),
    })
    const page = rows.slice(0, limit)
    const mandates = await prisma.mandate.findMany({ where: { id: { in: page.map((r) => r.mandateId) } }, include: { plan: true } })
    const data = await Promise.all(page.map((r) => chargeView(prisma, r, mandates.find((m) => m.id === r.mandateId)!, networks)))
    return c.json({ data, has_more: rows.length > limit, next_cursor: rows.length > limit ? page.at(-1)!.id : null })
  })

  routes.get('/:id', async (c) => c.json(await view(c.req.param('id'), c.get('merchantId'))))

  /**
   * One more attempt now (the customer topped up and asks not to wait). Only for a refused charge;
   * the keeper still runs the free check first, so a retry without money sends nothing. An overdue
   * charge that fails again goes straight back to overdue: the 5-day window does not restart.
   */
  routes.post('/:id/retry', async (c) => {
    const merchantId = c.get('merchantId')
    const charge = await prisma.charge.findFirst({ where: { id: c.req.param('id'), merchantId } })
    if (!charge) throw notFound('Charge')
    if (!['failed', 'overdue'].includes(charge.status)) throw new ApiError(409, 'charge_not_retryable', `Charge is ${charge.status}`)
    const mandate = await prisma.mandate.findUniqueOrThrow({ where: { id: charge.mandateId } })
    if (!['active', 'overdue'].includes(mandate.status)) throw new ApiError(409, 'mandate_not_active', `Mandate is ${mandate.status}`)
    const { count } = await prisma.charge.updateMany({ where: { id: charge.id, status: { in: ['failed', 'overdue'] } }, data: { status: 'failed', nextAttemptAt: new Date() } })
    if (count === 0) throw new ApiError(409, 'charge_not_retryable', 'Charge changed meanwhile')
    return c.json(await view(charge.id, merchantId))
  })

  return routes
}
