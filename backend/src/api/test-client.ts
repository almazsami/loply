import { hmacHex } from './secrets'
import { signedPayload } from './auth'

/** A merchant-side client for tests and sandbox scripts: signs exactly as api-spec §2 says. */
export function signedRequest(
  fetcher: { request: (path: string, init: RequestInit) => Response | Promise<Response> },
  opts: { merchantId: string; secret: string; method?: string; path: string; body?: unknown; timestamp?: number; idempotencyKey?: string },
) {
  const method = opts.method ?? 'GET'
  const raw = opts.body === undefined ? '' : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000))
  const headers: Record<string, string> = {
    'x-merchant-id': opts.merchantId,
    'x-timestamp': ts,
    'x-signature': hmacHex(opts.secret, signedPayload(ts, method, opts.path, raw, opts.idempotencyKey ?? '')),
  }
  if (raw !== '') headers['content-type'] = 'application/json'
  if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey
  return fetcher.request(opts.path, { method, headers, body: raw === '' ? undefined : raw })
}
