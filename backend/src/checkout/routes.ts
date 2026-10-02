import { Hono, type Context, type MiddlewareHandler } from 'hono'
import { getConnInfo } from 'hono/bun'
import { getAddress, isAddress } from 'viem'
import { z } from 'zod'

import { formatUnits } from '../billing/pricing'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { defaultCheckoutBaseUrl } from '../api/routes'
import type { CheckoutChain, Terms } from './chain'
import { cancelByLink, cancelSchema, createCancelChallenge } from './cancel'
import { findByToken, offersOf, offerView, pageView, visibleStatus } from './page'
import { gasSchema, requestGasGrant, requestSponsoredMandate, SponsorRefusal, sponsorSchema } from './sponsor-request'

/**
 * The payer's side (docs/specs/checkout.md): public, no API key. The link token is the only
 * credential and opening it only shows (§3); every action that changes something is checked
 * again where it happens.
 */

export type CheckoutOptions = {
  prisma: DbClient
  networks: EvmNetwork[]
  /** Free reads per network id; a network without one cannot be checked (and is not offered). */
  chains: Map<string, CheckoutChain>
  now?: () => Date
  limits?: { perIpPerMinute?: number; perLinkPerMinute?: number }
  /** sign_url base, as the merchant API builds it: webhooks sent from here carry the same link. */
  checkoutBaseUrl?: string
  /**
   * Region cut-off (CLAUDE.md §7: no customers from the EU/EEA). The country comes from a header a
   * trusted proxy sets (e.g. Cloudflare `cf-ipcountry`); without one configured nothing is cut.
   * Which signal is enough is a question for the lawyer (checkout §4), not decided here.
   */
  geo?: { header: string; blocked: ReadonlySet<string> }
}

/** EU-27 and the other EEA states (IS, LI, NO), ISO 3166-1 alpha-2. Lawyer to confirm (checkout §4). */
export const euEeaCountries: ReadonlySet<string> = new Set(
  'AT BE BG HR CY CZ DK EE FI FR DE GR IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO'.split(' '),
)

/** Gas the payer must hold over the estimate: prices move between the check and the signature. */
const gasMarginBps = 15_000n

const checkSchema = z
  .object({
    network: z.enum(['bsc', 'polygon']),
    token: z.enum(['USDT', 'USDC']),
    payer: z.string().refine((a) => isAddress(a, { strict: false }), 'payer must be an address'),
  })
  .strict()

export function createCheckoutRoutes(opts: CheckoutOptions) {
  const { prisma, networks } = opts
  const now = opts.now ?? (() => new Date())
  const routes = new Hono()
  routes.use(fixedWindowLimit('ip', opts.limits?.perIpPerMinute ?? 120, (c) => clientIp(c), now))
  routes.use('/:token/*', fixedWindowLimit('link', opts.limits?.perLinkPerMinute ?? 60, (c) => c.req.param('token') ?? '', now))
  routes.use('/:token', fixedWindowLimit('link', opts.limits?.perLinkPerMinute ?? 60, (c) => c.req.param('token') ?? '', now))

  const regionBlocked = (c: Context) => {
    if (!opts.geo) return false
    const country = (c.req.header(opts.geo.header) ?? '').trim().toUpperCase()
    return opts.geo.blocked.has(country)
  }
  const refuseRegion = (c: Context) => c.json({ error: { code: 'region_blocked', message: 'Subscriptions are not available in your region' } }, 451)

  routes.get('/:token', async (c) => {
    const m = await findByToken(prisma, c.req.param('token'))
    if (!m) return notFound(c)
    c.header('Cache-Control', 'no-store')
    return c.json({ ...(await pageView(prisma, m, networks, now())), region_blocked: regionBlocked(c) })
  })
  // Signing up is refused in a blocked region; looking and cancelling never are.
  for (const action of ['check', 'sponsor', 'gas']) {
    routes.post(`/:token/${action}`, async (c, next) => (regionBlocked(c) ? refuseRegion(c) : next()))
  }

  routes.post('/:token/check', async (c) => {
    const m = await findByToken(prisma, c.req.param('token'))
    if (!m) return notFound(c)
    const parsed = checkSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'invalid_request', message: 'network, token and payer are required' } }, 400)
    const at = now()
    if (visibleStatus(m, at) !== 'pending') return c.json({ error: { code: 'not_pending', message: 'This link is not waiting for a signature' } }, 409)
    const offer = offersOf(m, networks).find((o) => o.network.chain === parsed.data.network && o.price.token === parsed.data.token)
    const chain = offer && opts.chains.get(offer.network.id)
    if (!offer || !chain) return c.json({ error: { code: 'offer_not_available', message: 'This network and token are not offered for this link' } }, 422)

    const payer = getAddress(parsed.data.payer)
    const view = offerView(m, offer.price, offer.network, at, false)
    const amount = BigInt(offer.price.amount.toFixed(0))
    const halted = await prisma.chainHalt.findUnique({ where: { network: offer.network.id } })
    const usesPermit = view.sign.permit !== null
    let state
    try {
      state = await chain.payerState(payer, view.token_address, usesPermit)
    } catch {
      return c.json({ error: { code: 'chain_unavailable', message: 'The network does not answer; try again in a minute' } }, 503)
    }
    const problems: string[] = []
    if (halted) problems.push('network_paused')
    if (state.balance < amount) problems.push('insufficient_balance')
    const hasAllowance = state.allowance >= amount
    // Sponsored (Polygon): the payer pays nothing when the token takes a permit or the allowance is
    // already there. Otherwise, and on BNB always, the payer's own transactions need gas (ADR 0005).
    const sponsored = view.gas === 'sponsored' && (usesPermit || hasAllowance)
    let nativeNeeded: bigint | null = null
    if (!sponsored) {
      const terms: Terms = { ...view.sign.terms, price: BigInt(view.sign.terms.price), capPerPeriod: BigInt(view.sign.terms.capPerPeriod) }
      try {
        const gas = await chain.payerGas(payer, terms, !hasAllowance)
        if ('revert' in gas) problems.push(gas.revert === 'simulation_failed' ? 'simulation_failed' : `simulation_failed:${gas.revert}`)
        else {
          nativeNeeded = (gas.wei * gasMarginBps) / 10_000n
          if (state.native < nativeNeeded) problems.push('insufficient_gas')
        }
      } catch {
        return c.json({ error: { code: 'chain_unavailable', message: 'The network does not answer; try again in a minute' } }, 503)
      }
    }
    return c.json({
      network: offer.network.chain,
      token: offer.price.token,
      path: sponsored ? 'sponsored' : 'payer',
      needs_approve: !sponsored && !hasAllowance,
      balance: formatUnits(state.balance, offer.price.decimals),
      customer_pays: view.customer_pays,
      native: sponsored ? null : { balance_wei: state.native.toString(), needed_wei: nativeNeeded?.toString() ?? null },
      mandate_nonce: state.mandateNonce.toString(),
      permit_nonce: state.permitNonce?.toString() ?? null,
      problems,
      ready: problems.length === 0,
      /** ADR 0005: offer the button only where it may help and has not been used. */
      gas_grant:
        !sponsored && problems.includes('insufficient_gas') && !problems.includes('insufficient_balance')
          ? (await prisma.sponsoredTx.findFirst({ where: { mandateId: m.id, kind: 'gas_grant' } }))
            ? 'used'
            : 'available'
          : null,
    })
  })

  /** Polygon (ADR 0005): the payer signed, we send. Records a request; the sponsor process sends it. */
  routes.post('/:token/sponsor', async (c) => {
    const m = await findByToken(prisma, c.req.param('token'))
    if (!m) return notFound(c)
    const parsed = sponsorSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'invalid_request', message: 'The signed mandate is malformed' } }, 400)
    try {
      const row = await requestSponsoredMandate(opts, m, parsed.data, now())
      return c.json({ status: row.status, attempt: row.attempt }, 202)
    } catch (error) {
      if (error instanceof SponsorRefusal) return c.json({ error: { code: error.code, message: refusalText[error.code] ?? error.code } }, error.status)
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return c.json({ error: { code: 'in_progress', message: refusalText.in_progress } }, 409)
      throw error
    }
  })

  /** BNB (ADR 0005): once per link, a little native coin so the payer can sign themselves. */
  routes.post('/:token/gas', async (c) => {
    const m = await findByToken(prisma, c.req.param('token'))
    if (!m) return notFound(c)
    const parsed = gasSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'invalid_request', message: 'network, token and payer are required' } }, 400)
    try {
      const row = await requestGasGrant(opts, m, parsed.data, now())
      return c.json({ status: row.status }, 202)
    } catch (error) {
      if (error instanceof SponsorRefusal) return c.json({ error: { code: error.code, message: refusalText[error.code] ?? error.code } }, error.status)
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return c.json({ error: { code: 'already_granted', message: refusalText.already_granted } }, 409)
      throw error
    }
  })

  /** checkout §6: a one-time message for the wallet to sign. */
  routes.post('/:token/cancel/challenge', async (c) => {
    const m = await findByToken(prisma, c.req.param('token'))
    if (!m) return notFound(c)
    try {
      return c.json(await createCancelChallenge(prisma, m, networks, now()))
    } catch (error) {
      if (error instanceof SponsorRefusal) return c.json({ error: { code: error.code, message: refusalText[error.code] ?? error.code } }, error.status)
      throw error
    }
  })

  routes.post('/:token/cancel', async (c) => {
    const m = await findByToken(prisma, c.req.param('token'))
    if (!m) return notFound(c)
    const parsed = cancelSchema.safeParse(await c.req.json().catch(() => null))
    if (!parsed.success) return c.json({ error: { code: 'invalid_request', message: 'A signature or the last six characters of the wallet address are required' } }, 400)
    try {
      const cancelled = await cancelByLink({ ...opts, checkoutBaseUrl: opts.checkoutBaseUrl ?? defaultCheckoutBaseUrl }, m, parsed.data, now())
      if (!cancelled) return c.json({ error: { code: 'not_cancellable', message: refusalText.not_cancellable } }, 409)
      return c.json({ status: 'cancelled' })
    } catch (error) {
      if (error instanceof SponsorRefusal) return c.json({ error: { code: error.code, message: refusalText[error.code] ?? error.code } }, error.status)
      // A used challenge (the database refuses a second use): the first request won.
      if (error instanceof Error && /is used or frozen/.test(error.message)) return c.json({ error: { code: 'bad_challenge', message: refusalText.bad_challenge } }, 422)
      throw error
    }
  })

  routes.notFound((c) => notFound(c))
  return routes
}

/** What the page can show the payer; codes stay stable for the page's own translations. */
const refusalText: Record<string, string> = {
  not_pending: 'This link is not waiting for a signature',
  offer_not_available: 'This network and token are not offered for this link',
  not_sponsored_here: 'On this network the wallet sends the transaction itself',
  network_paused: 'Payments on this network are paused; try again later',
  bad_deadline: 'The signature is too old or too long-lived; sign again',
  bad_expiry: 'The signed mandate does not last as long as the plan; sign again',
  bad_permit_deadline: 'The token permission is too old or too long-lived; sign again',
  bad_signature: 'The signature does not match the wallet',
  stale_nonce: 'The signature was made for an older state of the wallet; sign again',
  insufficient_balance: 'The wallet does not hold enough for the first payment',
  permit_not_supported: 'This token takes no permission by signature here',
  permit_too_small: 'The token permission is smaller than one payment',
  allowance_required: 'The wallet has not allowed the payment yet',
  in_progress: 'The previous signature is still being sent',
  already_sent: 'This subscription is already being set up',
  too_many_attempts: 'Too many attempts for this link; ask the merchant for a new one',
  daily_limit: 'Too many sign-ups today; try again tomorrow or pay the network fee yourself',
  chain_unavailable: 'The network does not answer; try again in a minute',
  not_needed_here: 'On this network we pay the network fee ourselves',
  already_granted: 'The network fee was already sent once for this link',
  simulation_failed: 'The wallet would refuse this subscription; nothing was sent',
  gas_not_needed: 'The wallet already holds enough for the network fee',
  gas_too_expensive: 'The network fee is unusually high right now; top up the wallet yourself or try later',
  not_cancellable: 'This subscription is not active',
  suffix_locked: 'Too many wrong attempts; confirm with the wallet signature instead',
  wrong_suffix: 'These are not the last six characters of the wallet address',
  bad_challenge: 'This confirmation is used or expired; start again',
}

function notFound(c: Context) {
  return c.json({ error: { code: 'not_found', message: 'This link does not exist' } }, 404)
}

/** The peer address as Bun saw it; behind a proxy the deploy must pass the client address (stage 10). */
function clientIp(c: Context) {
  try {
    return getConnInfo(c).remote.address ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Fixed one-minute windows in this process's memory, like the merchant API's (api/service.ts). */
function fixedWindowLimit(scope: string, limit: number, keyOf: (c: Context) => string, now: () => Date): MiddlewareHandler {
  const windows = new Map<string, { start: number; count: number }>()
  return async (c, next) => {
    const t = now().getTime()
    const start = t - (t % 60_000)
    const key = keyOf(c)
    let w = windows.get(key)
    if (!w || w.start !== start) {
      w = { start, count: 0 }
      windows.set(key, w)
      if (windows.size > 50_000) for (const [k, v] of windows) if (v.start !== start) windows.delete(k)
    }
    if (++w.count > limit) {
      c.header('Retry-After', String(Math.max(1, Math.ceil((start + 60_000 - t) / 1000))))
      return c.json({ error: { code: 'rate_limited', message: `Too many requests (${scope})` } }, 429)
    }
    await next()
  }
}
