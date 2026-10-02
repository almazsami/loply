import { Hono } from 'hono'
import { getAddress, isAddress } from 'viem'
import { z } from 'zod'

import type { EvmNetwork, TokenSymbol } from '../chains/networks'
import type { DbClient } from '../db'
import { accounts, assetOf } from '../ledger/accounts'
import { createLedger, InsufficientFundsError, isUniqueViolation, payoutData } from '../ledger/ledger'
import { formatUnits } from '../billing/pricing'
import { ApiError, badRequest, notFound, unprocessable } from './errors'
import { parseBody } from './plans'
import { newId } from './secrets'
import type { ApiEnv } from './routes'

/**
 * Balances and payouts, api-spec §3.4. A payout request reserves the money at once
 * (available → payout_reserved); the transfer itself is sent on an operator's command
 * (`bun run payouts send`, owner's decision 2026-10-02) and booked from the final chain event.
 */

const payoutSchema = z
  .object({
    network: z.enum(['bsc', 'polygon', 'solana']),
    token: z.enum(['USDT', 'USDC']),
    amount: z.string().max(40),
    address: z.string().max(100),
    idempotency_key: z.string().min(1).max(255).optional(),
  })
  .strict()

/** "1000.00" → minimal units, exact; at most the token's decimals. */
export function parseTokenAmount(value: string, decimals: number): bigint | null {
  const m = new RegExp(`^(0|[1-9][0-9]{0,17})(?:\\.([0-9]{1,${decimals}}))?$`).exec(value)
  if (!m) return null
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0')
}

export function createPayoutRoutes(opts: { prisma: DbClient; networks: EvmNetwork[] }) {
  const { prisma, networks } = opts
  const ledger = createLedger({ prisma, networks, log: () => {} })
  const routes = new Hono<ApiEnv>()
  const chainOf = (id: string) => networks.find((n) => n.id === id)?.chain ?? id
  const decimalsOf = (p: { network: string; tokenAddress: string }) =>
    Object.values(networks.find((n) => n.id === p.network)?.tokens ?? {}).find((t) => t?.address.toLowerCase() === p.tokenAddress)?.decimals ?? 0
  const view = (p: Parameters<typeof payoutData>[0]) => payoutData(p, decimalsOf(p), chainOf(p.network))

  return routes
    .get('/balances', async (c) => {
      const merchantId = c.get('merchantId')
      const out = []
      for (const n of networks) {
        for (const [symbol, token] of Object.entries(n.tokens)) {
          if (!token) continue
          const asset = assetOf(n, token.address)
          const [available, pending, hold, reserved] = await Promise.all([
            ledger.balance(accounts.available(merchantId, asset).code),
            ledger.balance(accounts.pendingAml(merchantId, asset).code),
            ledger.balance(accounts.hold(merchantId, asset).code),
            ledger.balance(accounts.payoutReserved(merchantId, asset).code),
          ])
          out.push({
            network: n.chain,
            token: symbol,
            available: formatUnits(available, token.decimals),
            pending_aml: formatUnits(pending, token.decimals),
            on_hold: formatUnits(hold, token.decimals),
            // Requested payouts not yet on chain: not available any more, not gone yet.
            payout_pending: formatUnits(reserved, token.decimals),
          })
        }
      }
      return c.json({ balances: out })
    })
    .post('/payouts', async (c) => {
      const merchantId = c.get('merchantId')
      const body = parseBody(payoutSchema, c.get('rawBody'))
      const key = c.req.header('idempotency-key') ?? body.idempotency_key
      if (!key) throw badRequest('Idempotency-Key header (or idempotency_key) is required')
      const n = networks.find((x) => x.chain === body.network)
      const token = n?.tokens[body.token as TokenSymbol]
      if (!n || !token) throw unprocessable('network_not_available', 'Network or token is not available', { network: body.network, token: body.token })
      const amount = parseTokenAmount(body.amount, token.decimals)
      if (amount === null || amount === 0n) throw badRequest(`amount must be a positive decimal string with at most ${token.decimals} decimals`)
      if (!isAddress(body.address) || /^0x0{40}$/i.test(body.address)) throw badRequest('address is not a valid address')
      const address = getAddress(body.address).toLowerCase()
      // Never to ourselves: the money would loop back as nobody's and halt the network.
      const ours = [...n.treasuries, ...n.payouts, n.mandates, ...Object.values(n.tokens).map((t) => t!.address)].filter(Boolean).map((a) => a!.toLowerCase())
      if (ours.includes(address)) throw unprocessable('address_not_allowed', 'This address belongs to Loply')
      const asset = assetOf(n, token.address)

      let p = await prisma.payout.findUnique({ where: { merchantId_idempotencyKey: { merchantId, idempotencyKey: key } } })
      if (!p) {
        try {
          p = await prisma.payout.create({
            data: { id: newId('po'), merchantId, idempotencyKey: key, network: n.id, token: body.token, tokenAddress: token.address.toLowerCase(), asset, amount: amount.toString(), address, status: 'reserving' },
          })
        } catch (error) {
          if (!isUniqueViolation(error)) throw error
          p = await prisma.payout.findUniqueOrThrow({ where: { merchantId_idempotencyKey: { merchantId, idempotencyKey: key } } })
        }
      }
      if (p.network !== n.id || p.token !== body.token || p.address !== address || BigInt(p.amount.toFixed(0)) !== amount) {
        throw new ApiError(409, 'idempotency_conflict', 'This Idempotency-Key was used for a different payout')
      }
      if (p.status === 'rejected') throw unprocessable(p.reason ?? 'rejected', 'The payout was refused', { payout_id: p.id })
      if (p.status === 'reserving') {
        // Idempotent in the ledger too (request id = payout id): a crash here is finished on retry.
        try {
          await ledger.reservePayout({ requestId: p.id, merchantId, asset, amount })
        } catch (error) {
          if (!(error instanceof InsufficientFundsError)) throw error
          // A concurrent request with the same key may have reserved it already: then the balance is
          // short *because of this payout*, and it is accepted, not refused.
          const reserved = await prisma.ledgerTransaction.findUnique({ where: { idempotencyKey: `payout_reserve:${merchantId}:${p.id}` } })
          if (!reserved) {
            await prisma.payout.updateMany({ where: { id: p.id, status: 'reserving' }, data: { status: 'rejected', reason: 'insufficient_funds' } })
            const available = await ledger.balance(accounts.available(merchantId, asset).code)
            throw unprocessable('insufficient_funds', 'Not enough available balance', { required: body.amount, available: formatUnits(available, token.decimals) })
          }
        }
        // Conditional: of two concurrent requests, the second changes nothing.
        await prisma.payout.updateMany({ where: { id: p.id, status: 'reserving' }, data: { status: 'requested' } })
        p = await prisma.payout.findUniqueOrThrow({ where: { id: p.id } })
        return c.json(view(p), 201)
      }
      c.header('Idempotent-Replayed', 'true')
      return c.json(view(p), 201)
    })
    .get('/payouts', async (c) => {
      const rows = await prisma.payout.findMany({ where: { merchantId: c.get('merchantId') }, orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(Number(c.req.query('limit') ?? 20) || 20, 1), 100) })
      return c.json({ data: rows.map(view) })
    })
    .get('/payouts/:id', async (c) => {
      const p = await prisma.payout.findFirst({ where: { id: c.req.param('id'), merchantId: c.get('merchantId') } })
      if (!p) throw notFound('Payout')
      return c.json(view(p))
    })
}
