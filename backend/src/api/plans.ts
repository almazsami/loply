import { Hono } from 'hono'
import { z } from 'zod'

import { centsToUnits, formatCents, formatUnits, parseUsd, priceInCents, PricingError } from '../billing/pricing'
import { defaultRetryDays, maxRetryDays, nominalSeconds, onchainPeriodSeconds, periods } from '../billing/periods'
import type { EvmNetwork, TokenSymbol } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { badRequest, notFound, unprocessable } from './errors'
import { idempotent } from './idempotency'
import { newId } from './secrets'
import type { ApiEnv } from './routes'

/**
 * Plans, api-spec §3.1. The API names networks by chain (`bsc`, `polygon`); which deployment that
 * is (mainnet or testnet) is decided by the server's network mode, never by the merchant.
 */

const apiNetworks = ['bsc', 'polygon', 'solana'] as const
const tokenSymbols = ['USDT', 'USDC'] as const

export const metadataSchema = z
  .record(z.string().max(40), z.union([z.string().max(500), z.number(), z.boolean(), z.null()]))
  .refine((m) => Object.keys(m).length <= 20, 'at most 20 metadata keys')

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    amount: z.string(),
    currency: z.literal('USD').default('USD'),
    period: z.enum(periods),
    period_custom_seconds: z.number().int().nullable().default(null),
    max_charges: z.number().int().min(1).max(65_535).nullable().default(null),
    retry_days: z.number().int().min(0).max(30).optional(),
    networks: z.array(z.enum(apiNetworks)).min(1).optional(),
    tokens: z.array(z.enum(tokenSymbols)).min(1).optional(),
    fee_bearer: z.enum(['customer', 'merchant']).default('customer'),
    metadata: metadataSchema.default({}),
  })
  .strict()

const patchSchema = z.object({ name: z.string().trim().min(1).max(200).optional(), metadata: metadataSchema.optional() }).strict()

export function parseBody<T extends z.ZodType>(schema: T, raw: string): z.infer<T> {
  let json: unknown
  try {
    json = raw === '' ? {} : JSON.parse(raw)
  } catch {
    throw badRequest('Body is not valid JSON')
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    throw badRequest('Invalid request body', { fields: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) })
  }
  return parsed.data
}

type PlanRow = Prisma.PlanGetPayload<{ include: { prices: true } }>

export function chainOf(networks: EvmNetwork[], networkId: string) {
  return networks.find((n) => n.id === networkId)?.chain ?? networkId
}

export function planView(plan: PlanRow, networks: EvmNetwork[]) {
  const prices = [...plan.prices].sort((a, b) => (a.network + a.token).localeCompare(b.network + b.token))
  const units = (v: Prisma.Decimal, d: number) => formatUnits(BigInt(v.toFixed(0)), d)
  return {
    plan_id: plan.id,
    name: plan.name,
    amount: formatCents(plan.priceCents),
    currency: plan.currency,
    period: plan.period,
    period_custom_seconds: plan.period === 'custom' ? plan.periodSeconds : null,
    max_charges: plan.maxCharges,
    retry_days: plan.retryDays,
    networks: [...new Set(prices.map((p) => chainOf(networks, p.network)))],
    tokens: [...new Set(prices.map((p) => p.token))],
    fee_bearer: plan.feeBearer,
    metadata: plan.metadata,
    status: plan.archivedAt ? 'archived' : 'active',
    created_at: plan.createdAt.toISOString(),
    archived_at: plan.archivedAt?.toISOString() ?? null,
    pricing: prices.map((p) => ({
      network: chainOf(networks, p.network),
      token: p.token,
      customer_pays: units(p.amount, p.decimals),
      merchant_receives: units(p.merchantCredit, p.decimals),
      breakdown: {
        price: units(p.price, p.decimals),
        commission: units(p.commission, p.decimals),
        transaction_fee: units(p.transactionFee, p.decimals),
      },
    })),
  }
}

export function createPlanRoutes(opts: { prisma: DbClient; networks: EvmNetwork[] }) {
  const { prisma, networks } = opts
  const plans = new Hono<ApiEnv>()

  async function own(merchantId: string, id: string) {
    const plan = await prisma.plan.findFirst({ where: { id, merchantId }, include: { prices: true } })
    if (!plan) throw notFound('Plan')
    return plan
  }

  plans.post('/', (c) => {
    const body = parseBody(createSchema, c.get('rawBody'))
    const priceCents = parseUsd(body.amount)
    if (priceCents === null) throw badRequest('amount must be a string with at most two decimals, e.g. "4.00"')
    if (body.period !== 'custom' && body.period_custom_seconds !== null) throw badRequest('period_custom_seconds is only for period "custom"')
    let periodSeconds: number
    try {
      periodSeconds = nominalSeconds(body.period, body.period_custom_seconds)
    } catch (e) {
      throw badRequest((e as Error).message)
    }

    return (async () => {
    // ADR 0008: retries fit inside the merchant's period tolerance, or the next charge would slip.
    const merchant = await prisma.merchant.findUniqueOrThrow({ where: { id: c.get('merchantId') } })
    const maxRetry = maxRetryDays(periodSeconds, onchainPeriodSeconds(periodSeconds, merchant.periodToleranceSeconds))
    if (body.retry_days !== undefined && body.retry_days > maxRetry) {
      throw unprocessable('retry_days_too_long', `retry_days can be at most ${maxRetry} for this period`, { max_retry_days: maxRetry })
    }
    const retryDays = body.retry_days ?? Math.min(defaultRetryDays, maxRetry)
    const wanted = body.networks ?? networks.map((n) => n.chain)
    const unavailable = wanted.filter((w) => !networks.some((n) => n.chain === w))
    if (unavailable.length > 0) throw unprocessable('network_not_available', 'Network is not available', { networks: unavailable })
    const rows: Prisma.PlanPriceCreateManyPlanInput[] = []
    for (const n of networks.filter((x) => wanted.includes(x.chain))) {
      for (const symbol of body.tokens ?? tokenSymbols) {
        const token = n.tokens[symbol as TokenSymbol]
        if (!token) continue
        let p
        try {
          p = centsToUnits(priceInCents(priceCents, body.fee_bearer, n.tariff), token.decimals)
        } catch (e) {
          if (e instanceof PricingError) throw unprocessable(e.code, e.message, { network: n.chain, token: symbol })
          throw e
        }
        rows.push({
          network: n.id,
          token: symbol,
          tokenAddress: token.address.toLowerCase(),
          decimals: token.decimals,
          price: p.price.toString(),
          commission: p.commission.toString(),
          transactionFee: p.transactionFee.toString(),
          amount: p.amount.toString(),
          merchantCredit: p.merchantCredit.toString(),
          cap: ((p.price * BigInt(n.tariff.capMultiplierBps)) / 10_000n).toString(),
        })
      }
    }
    // USDC on BNB Chain is not offered (ADR 0004): asking for nothing but that leaves no option.
    if (rows.length === 0) throw unprocessable('no_payment_options', 'No network offers the requested tokens')

    return idempotent(c, prisma, async (tx) => {
      const plan = await tx.plan.create({
        data: {
          id: newId('pl'),
          merchantId: c.get('merchantId'),
          name: body.name,
          priceCents,
          period: body.period,
          periodSeconds,
          maxCharges: body.max_charges,
          retryDays,
          feeBearer: body.fee_bearer,
          metadata: body.metadata,
          prices: { createMany: { data: rows } },
        },
        include: { prices: true },
      })
      return { status: 201, body: planView(plan, networks) }
    })
    })()
  })

  plans.get('/', async (c) => {
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 100)
    const includeArchived = c.req.query('include_archived') === 'true'
    const rows = await prisma.plan.findMany({
      where: { merchantId: c.get('merchantId'), ...(includeArchived ? {} : { archivedAt: null }) },
      include: { prices: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(c.req.query('cursor') ? { cursor: { id: c.req.query('cursor')! }, skip: 1 } : {}),
    })
    const page = rows.slice(0, limit)
    return c.json({ data: page.map((p) => planView(p, networks)), has_more: rows.length > limit, next_cursor: rows.length > limit ? page.at(-1)!.id : null })
  })

  plans.get('/:id', async (c) => c.json(planView(await own(c.get('merchantId'), c.req.param('id')), networks)))

  plans.patch('/:id', async (c) => {
    const body = parseBody(patchSchema, c.get('rawBody'))
    const plan = await own(c.get('merchantId'), c.req.param('id'))
    const updated = await prisma.plan.update({
      where: { id: plan.id },
      data: { ...(body.name !== undefined ? { name: body.name } : {}), ...(body.metadata !== undefined ? { metadata: body.metadata } : {}) },
      include: { prices: true },
    })
    return c.json(planView(updated, networks))
  })

  // Archives: no new mandates for this plan; existing ones keep being charged (api-spec §3.1).
  plans.delete('/:id', async (c) => {
    const plan = await own(c.get('merchantId'), c.req.param('id'))
    // Conditional: of two concurrent archives, the second changes nothing instead of failing.
    await prisma.plan.updateMany({ where: { id: plan.id, archivedAt: null }, data: { archivedAt: new Date() } })
    return c.json(planView(await own(c.get('merchantId'), plan.id), networks))
  })

  return plans
}
