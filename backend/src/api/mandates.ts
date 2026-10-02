import { Hono } from 'hono'
import { getAddress } from 'viem'
import { z } from 'zod'

import { formatUnits } from '../billing/pricing'
import { cancelByMerchant, createPendingMandate, MandateError, mandateView } from '../billing/mandates'
import type { ChainAdapter } from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { ApiError, badRequest, notFound, unprocessable } from './errors'
import { idempotent } from './idempotency'
import { metadataSchema, parseBody } from './plans'
import type { ApiEnv } from './routes'

/** Mandates (subscriptions), api-spec §3.2. */

const createSchema = z
  .object({
    plan_id: z.string().min(1).max(64),
    customer_ref: z.string().trim().min(1).max(200),
    network: z.enum(['bsc', 'polygon', 'solana']).optional(),
    token: z.enum(['USDT', 'USDC']).optional(),
    success_url: z
      .string()
      .max(2000)
      .refine((u) => {
        try {
          return new URL(u).protocol === 'https:'
        } catch {
          return false
        }
      }, 'success_url must be an https URL')
      .optional(),
    metadata: metadataSchema.default({}),
    retry_days: z.number().int().min(0).max(30).optional(),
  })
  .strict()

const statuses = ['pending', 'active', 'overdue', 'cancelled', 'exhausted', 'expired'] as const

/** An allowance this large is "approve max": showing 1.15e71 dollars helps nobody. */
const unlimited = 2n ** 128n

export function createMandateRoutes(opts: {
  prisma: DbClient
  networks: EvmNetwork[]
  chains: Map<string, { adapter: ChainAdapter }>
  checkoutBaseUrl: string
}) {
  const { prisma, networks } = opts
  const routes = new Hono<ApiEnv>()
  const view = (m: Prisma.MandateGetPayload<{ include: { plan: true } }>) => mandateView(m, networks, opts.checkoutBaseUrl)

  routes.post('/', (c) => {
    const body = parseBody(createSchema, c.get('rawBody'))
    const network = body.network === undefined ? null : (networks.find((n) => n.chain === body.network) ?? null)
    if (body.network !== undefined && !network) throw unprocessable('network_not_available', 'Network is not available', { network: body.network })
    return idempotent(c, prisma, async (tx) => {
      try {
        const m = await createPendingMandate(tx, {
          merchantId: c.get('merchantId'),
          planId: body.plan_id,
          network,
          token: body.token ?? null,
          customerRef: body.customer_ref,
          successUrl: body.success_url ?? null,
          metadata: body.metadata,
          retryDays: body.retry_days ?? null,
        })
        return { status: 201, body: view(m) }
      } catch (e) {
        if (e instanceof MandateError) throw e.code === 'plan_not_found' ? notFound('Plan') : unprocessable(e.code, e.message)
        throw e
      }
    })
  })

  routes.get('/', async (c) => {
    const status = c.req.query('status')
    if (status !== undefined && !statuses.includes(status as (typeof statuses)[number])) throw badRequest('unknown status')
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 100)
    const rows = await prisma.mandate.findMany({
      where: {
        merchantId: c.get('merchantId'),
        ...(status ? { status } : {}),
        ...(c.req.query('plan_id') ? { planId: c.req.query('plan_id') } : {}),
        ...(c.req.query('customer_ref') ? { customerRef: c.req.query('customer_ref') } : {}),
      },
      include: { plan: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(c.req.query('cursor') ? { cursor: { id: c.req.query('cursor')! }, skip: 1 } : {}),
    })
    const page = rows.slice(0, limit)
    return c.json({ data: page.map(view), has_more: rows.length > limit, next_cursor: rows.length > limit ? page.at(-1)!.id : null })
  })

  routes.get('/:id', async (c) => {
    const m = await prisma.mandate.findFirst({ where: { id: c.req.param('id'), merchantId: c.get('merchantId') }, include: { plan: { include: { prices: true } } } })
    if (!m) throw notFound('Mandate')
    return c.json({ ...view(m), onchain: await onchain(m) })
  })

  /**
   * Live state from the chain (api-spec §3.2): what merchants otherwise build an indexer for. Two
   * free reads; when the chain does not answer the field is null, the rest of the answer stands.
   */
  async function onchain(m: Prisma.MandateGetPayload<{ include: { plan: { include: { prices: true } } } }>) {
    if (m.network === null) return null
    const chain = opts.chains.get(m.network)
    const network = networks.find((n) => n.id === m.network)
    if (!chain || !network?.mandates || m.chainMandateId === null || !m.payerAddress) return null
    // Bound on a retired contract: the configured adapter cannot read it (and must not guess).
    if (m.contractAddress !== network.mandates.toLowerCase()) return null
    const offer = m.plan.prices.find((p) => p.network === m.network && p.token === m.token)!
    const amount = BigInt(offer.amount.toFixed(0))
    try {
      const [state, funds] = await Promise.all([
        chain.adapter.getMandate(`${network.id}:${network.mandates}:${m.chainMandateId.toFixed(0)}`),
        chain.adapter.payerFunds(getAddress(offer.tokenAddress), getAddress(m.payerAddress)),
      ])
      if (!state) return null
      return {
        status: state.status,
        balance_sufficient: funds.balance >= amount,
        allowance_remaining: funds.allowance >= unlimited ? 'unlimited' : formatUnits(funds.allowance, offer.decimals),
        cap_per_period: formatUnits(state.capPerPeriod, offer.decimals),
        charged_this_period: formatUnits(state.chargedInWindow, offer.decimals),
        expires_at: new Date(state.expiry * 1000).toISOString(),
        block_number: state.blockNumber.toString(),
      }
    } catch {
      return null
    }
  }

  routes.delete('/:id', async (c) => {
    const m = await cancelByMerchant(prisma, c.get('merchantId'), c.req.param('id'), view)
    if (!m) throw notFound('Mandate')
    // Cancelling a cancelled mandate is a harmless repeat; an exhausted or expired one has nothing to cancel.
    if (m.status !== 'cancelled') throw new ApiError(409, 'mandate_not_active', `Mandate is ${m.status}`)
    return c.json(view(m))
  })

  return routes
}
