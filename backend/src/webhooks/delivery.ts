import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

import type { Secrets } from '../api/secrets'
import { hmacHex } from '../api/secrets'
import type { DbClient } from '../db'
import { webhookSecretOf } from '../merchants/merchants'

/**
 * Webhook delivery, webhooks-spec §4-5.
 *   X-Loply-Signature: t=<unix>,v1=hex(HMAC-SHA256(webhook_secret, t + "." + raw_body))
 *   X-Loply-Event-Id: evt_…
 * Success: any 2xx within 10 s. Anything else is retried at 0, 1 min, 5 min, 15 min, 1 h, 6 h, 24 h:
 * seven attempts, then `failed`. Redirects are not followed: a merchant URL must not be able to
 * bounce our request to somewhere else.
 */

export const retrySchedule = [0, 60, 300, 900, 3600, 21_600, 86_400] as const
const timeoutMs = 10_000
/** A worker that died mid-delivery leaves the row `delivering`; after this it is picked up again. */
const leaseMs = 60_000

export function signatureHeader(secret: string, timestamp: number, body: string) {
  return `t=${timestamp},v1=${hmacHex(secret, `${timestamp}.${body}`)}`
}

/**
 * Addresses a webhook must never reach: our machine, private networks, link-local and cloud
 * metadata, carrier NAT, documentation, benchmarking, multicast and reserved ranges (IANA special
 * purpose registries). IPv6 forms that embed IPv4 (::ffff:7f00:1 is 127.0.0.1, NAT64) are refused
 * outright: no merchant endpoint needs them. Parsing is Node's own (net.BlockList).
 */
// Two lists: Node matches IPv4 against an IPv4-mapped IPv6 rule too (::ffff:0:0/96 would block
// every IPv4 address), so each family is checked only against its own rules.
const blocked4 = new BlockList()
const blocked6 = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked4.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['::ffff:0:0', 96], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked6.addSubnet(net, prefix, 'ipv6')

export function isPrivateAddress(ip: string) {
  const family = isIP(ip)
  if (family === 4) return blocked4.check(ip, 'ipv4')
  if (family === 6) return blocked6.check(ip, 'ipv6')
  return true // not an address at all: refuse
}

export type SendResult = { ok: boolean; statusCode: number | null; error: string | null; durationMs: number; responseBody?: string }

export type Resolver = (host: string) => Promise<string[]>
const systemResolver: Resolver = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

/**
 * One POST. Outside testnet the host must resolve to public addresses only (SSRF: a merchant
 * URL must never reach our database, metadata service or internal routes).
 */
export async function sendSigned(
  url: string,
  secret: string,
  eventId: string,
  body: string,
  opts: { allowPrivate: boolean; resolve?: Resolver; fetcher?: typeof fetch; keepResponse?: boolean },
): Promise<SendResult> {
  const started = Date.now()
  const done = (r: Omit<SendResult, 'durationMs'>) => ({ ...r, durationMs: Date.now() - started })
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
    if (!opts.allowPrivate) {
      const addresses = isIP(host) ? [host] : await (opts.resolve ?? systemResolver)(host)
      if (addresses.length === 0 || addresses.some(isPrivateAddress)) return done({ ok: false, statusCode: null, error: 'endpoint resolves to a private address' })
    }
    const res = await (opts.fetcher ?? fetch)(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'Loply-Webhooks/1',
        'x-loply-signature': signatureHeader(secret, Math.floor(Date.now() / 1000), body),
        'x-loply-event-id': eventId,
      },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = opts.keepResponse ? (await res.text()).slice(0, 1024) : undefined
    if (!opts.keepResponse) await res.body?.cancel()
    return done({ ok: res.status >= 200 && res.status < 300, statusCode: res.status, error: null, responseBody: text })
  } catch (error) {
    const name = error instanceof Error ? error.name : 'error'
    // Never the message: it can quote the URL, which may carry a merchant's token.
    return done({ ok: false, statusCode: null, error: name === 'TimeoutError' ? 'timeout after 10 s' : `request failed (${name})` })
  }
}

export function createWebhookDispatcher(opts: {
  prisma: DbClient
  secrets: Secrets
  /** Testnet only: lets a receiver on this machine (http://127.0.0.1) get our webhooks. */
  allowPrivate: boolean
  resolve?: Resolver
  fetcher?: typeof fetch
  log?: (line: Record<string, unknown>) => void
}) {
  const { prisma } = opts
  const log = opts.log ?? ((line) => console.log(JSON.stringify({ service: 'webhooks', ...line })))

  /** Claims due deliveries (SKIP LOCKED: two workers never take the same one) and sends them. */
  async function deliverDue(limit = 20, now = new Date()) {
    const claimed = await prisma.$queryRaw<{ event_id: string }[]>`
      UPDATE webhook_delivery SET status = 'delivering', next_attempt_at = ${new Date(now.getTime() + leaseMs)}, updated_at = now()
      WHERE event_id IN (
        SELECT event_id FROM webhook_delivery
        WHERE (status = 'pending' OR status = 'delivering') AND next_attempt_at <= ${now}
        ORDER BY next_attempt_at FOR UPDATE SKIP LOCKED LIMIT ${limit})
        -- Re-checked on the locked row: a delivery another worker claimed meanwhile is not due any more.
        AND (status = 'pending' OR status = 'delivering') AND next_attempt_at <= ${now}
      RETURNING event_id`
    const outcomes = { delivered: 0, retry: 0, failed: 0, no_endpoint: 0, error: 0 }
    for (const { event_id } of claimed) {
      try {
        outcomes[await deliverOne(event_id, now)]++
      } catch (error) {
        // One broken delivery (a key that no longer derives, a database hiccup) must not hold up
        // every other merchant's webhooks. It goes back to the queue in 5 minutes; nothing was sent.
        outcomes.error++
        const name = error instanceof Error ? error.name : 'error'
        await prisma.webhookDelivery.update({
          where: { eventId: event_id },
          data: { status: 'pending', nextAttemptAt: new Date(now.getTime() + 300_000), lastError: `internal error (${name})` },
        })
        log({ level: 'alert', event: 'webhook_internal_error', eventId: event_id, error: name })
      }
    }
    return outcomes
  }

  /** `now` is the claim time: the next attempt is scheduled from it. */
  async function deliverOne(eventId: string, now = new Date()): Promise<'delivered' | 'retry' | 'failed' | 'no_endpoint'> {
    const event = await prisma.webhookEvent.findUniqueOrThrow({ where: { id: eventId } })
    const delivery = await prisma.webhookDelivery.findUniqueOrThrow({ where: { eventId } })
    const merchant = await prisma.merchant.findUniqueOrThrow({ where: { id: event.merchantId } })
    const secret = await webhookSecretOf(prisma, opts.secrets, merchant.id)
    if (!merchant.webhookUrl || !secret) {
      await prisma.webhookDelivery.update({ where: { eventId }, data: { status: 'no_endpoint', lastError: 'no webhook URL' } })
      return 'no_endpoint'
    }
    const attempt = delivery.attempts + 1
    const startedAt = new Date()
    const r = await sendSigned(merchant.webhookUrl, secret, event.id, event.body, opts)
    const last = attempt >= retrySchedule.length
    const outcome = r.ok ? 'delivered' : last ? 'failed' : 'retry'
    await prisma.$transaction([
      prisma.webhookAttempt.create({ data: { eventId, attempt, startedAt, durationMs: r.durationMs, statusCode: r.statusCode, error: r.error } }),
      prisma.webhookDelivery.update({
        where: { eventId },
        data: {
          attempts: attempt,
          status: r.ok ? 'delivered' : last ? 'failed' : 'pending',
          nextAttemptAt: r.ok || last ? now : new Date(now.getTime() + retrySchedule[attempt]! * 1000),
          lastStatusCode: r.statusCode,
          lastError: r.error,
          deliveredAt: r.ok ? new Date() : null,
        },
      }),
    ])
    // Ids and outcomes only: the URL may hold a merchant token, the body customer data.
    log({ level: r.ok ? 'info' : 'warn', event: 'webhook', eventId, attempt, outcome, statusCode: r.statusCode })
    return outcome
  }

  /** POST /webhooks/deliveries/{id}/retry: one more attempt now, whatever the schedule said. */
  async function retryNow(merchantId: string, eventId: string) {
    const { count } = await prisma.webhookDelivery.updateMany({
      where: { eventId, merchantId, status: { in: ['failed', 'pending', 'no_endpoint', 'delivered'] } },
      data: { status: 'pending', nextAttemptAt: new Date() },
    })
    return count === 1
  }

  return { deliverDue, deliverOne, retryNow }
}
