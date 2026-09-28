import { Hono } from 'hono'

import {
  ChainMismatchError,
  ChainUnavailableError,
  InvalidMandateRefError,
  type ChainAdapter,
  type MandateState,
} from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'

/**
 * Internal, loopback-only view of a mandate straight from the chain. Stage 2a; it becomes the
 * `onchain` block of `GET /v1/mandates/{id}` once mandates live in our database (stage 5).
 * Amounts are integer minimal units, serialised as decimal strings.
 */
export function createInternalMandateRoutes(adapters: Map<string, { adapter: ChainAdapter; network: EvmNetwork }>) {
  const routes = new Hono()

  routes.get('/:ref', async (c) => {
    const ref = c.req.param('ref')
    const entry = adapters.get(ref.split(':')[0] ?? '')
    if (!entry) return c.json(error('INVALID_MANDATE_REF', 'Unknown or disabled network in mandate reference'), 400)

    const rawAmount = c.req.query('amount')
    if (rawAmount !== undefined && !/^(0|[1-9][0-9]{0,77})$/.test(rawAmount)) {
      return c.json(error('INVALID_AMOUNT', 'amount must be an integer in minimal token units'), 400)
    }

    try {
      const mandate = await entry.adapter.getMandate(ref)
      if (!mandate) return c.json(error('MANDATE_NOT_FOUND', 'No such mandate on chain'), 404)

      let preview: { amount: string; ok: boolean; reason: string } | undefined
      if (rawAmount !== undefined) {
        const [result] = await entry.adapter.previewCharges([
          { mandate: ref, amount: BigInt(rawAmount), chargeRef: 'internal-preview' },
        ])
        preview = { amount: rawAmount, ok: result!.ok, reason: result!.reason }
      }

      return c.json({ ref, network: mandate.network, onchain: serialise(mandate, entry.network), preview: preview ?? null })
    } catch (e) {
      if (e instanceof InvalidMandateRefError) return c.json(error('INVALID_MANDATE_REF', e.message), 400)
      if (e instanceof ChainUnavailableError) return c.json(error('CHAIN_UNAVAILABLE', 'No node answered'), 503)
      if (e instanceof ChainMismatchError) {
        console.error(e.message)
        return c.json(error('CHAIN_MISCONFIGURED', 'Node reports a different chain'), 503)
      }
      throw e
    }
  })

  return routes
}

function serialise(m: MandateState, network: EvmNetwork) {
  const decimals = m.token.symbol ? network.tokens[m.token.symbol]?.decimals ?? null : null
  return {
    status: m.status,
    payer: m.payer,
    token: { address: m.token.address, symbol: m.token.symbol, decimals },
    price: m.price.toString(),
    cap_per_period: m.capPerPeriod.toString(),
    charged_in_window: m.chargedInWindow.toString(),
    period_seconds: m.period,
    window_start: m.windowStart === null ? null : new Date(m.windowStart * 1000).toISOString(),
    cycles_done: m.cyclesDone,
    max_cycles: m.maxCycles,
    expires_at: new Date(m.expiry * 1000).toISOString(),
    block_number: m.blockNumber.toString(),
  }
}

function error(code: string, message: string) {
  return { error: { code, message } }
}
