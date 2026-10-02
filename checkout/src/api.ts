// The page's only server: this backend, same origin (/checkout/{token}). No third-party calls.

export type Offer = {
  network: string
  chain_id: number
  token: string
  token_address: `0x${string}`
  decimals: number
  customer_pays: string
  breakdown: { price: string; commission: string; transaction_fee: string } | null
  cap: string
  gas: 'payer' | 'sponsored'
  available: boolean
  contract: `0x${string}`
  wallet: { chainName: string; nativeSymbol: string; publicRpcUrl: string; explorer: string }
  sign: {
    domain: { name: string; version: string; chainId: number; verifyingContract: `0x${string}` }
    terms: { token: `0x${string}`; price: string; capPerPeriod: string; period: number; maxCycles: number; expiry: number; checkoutRef: `0x${string}` }
    permit: { name: string; version: string; verifyingContract: `0x${string}`; salt?: `0x${string}`; chainId?: number } | null
  }
}

export type Page = {
  status: string
  region_blocked: boolean
  merchant: { name: string }
  plan: { name: string; price: string; currency: string; period: string; period_seconds: number; max_charges: number | null }
  expires_at: string | null
  network_fixed: boolean
  offers: Offer[]
  subscription: null | {
    network: string
    token: string
    payer: string | null
    chain_id: number | null
    contract: `0x${string}` | null
    chain_mandate_id: string | null
    wallet: Offer['wallet'] | null
    next_charge_at: string | null
    charges_done: number
    charges: { charged_at: string | null; amount: string | null; tx_hash: string | null }[]
    cancelled_at: string | null
    cancelled_by: string | null
  }
  sponsored: null | { kind: string; status: string; reason: string | null; tx_hash: string | null }
  success_url: string | null
}

export type Check = {
  network: string
  token: string
  path: 'payer' | 'sponsored'
  needs_approve: boolean
  balance: string
  customer_pays: string
  native: { balance_wei: string; needed_wei: string | null } | null
  mandate_nonce: string
  permit_nonce: string | null
  problems: string[]
  ready: boolean
  gas_grant: 'available' | 'used' | null
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

/** The link token: /m/{token}. */
export function linkToken(path = location.pathname) {
  const m = path.match(/^\/m\/([A-Za-z0-9_-]{16,64})\/?$/)
  return m ? m[1]! : null
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'omit',
    cache: 'no-store',
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? res.statusText)
  return json as T
}

export const api = (token: string) => ({
  page: () => call<Page>('GET', `/checkout/${token}`),
  check: (b: { network: string; token: string; payer: string }) => call<Check>('POST', `/checkout/${token}/check`, b),
  sponsor: (b: unknown) => call<{ status: string }>('POST', `/checkout/${token}/sponsor`, b),
  gas: (b: { network: string; token: string; payer: string }) => call<{ status: string }>('POST', `/checkout/${token}/gas`, b),
  cancelChallenge: () => call<{ domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, string> }>('POST', `/checkout/${token}/cancel/challenge`),
  cancel: (b: unknown) => call<{ status: string }>('POST', `/checkout/${token}/cancel`, b),
})
