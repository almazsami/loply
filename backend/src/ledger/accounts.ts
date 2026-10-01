import type { EvmNetwork } from '../chains/networks'

/**
 * Account codes, ledger-and-aml-spec §2. An asset is `network:TOKEN`; every account belongs to
 * exactly one. Assets grow on the debit side (D), liabilities and revenue on the credit side (C).
 */

export type Side = 'D' | 'C'

export type AccountRef = { code: string; asset: string; normalSide: Side; merchantId?: string }

/** `bsc:USDT`. A token missing from the config keeps its address, so it is never mixed with another. */
export function assetOf(network: Pick<EvmNetwork, 'id' | 'tokens'>, token: string): string {
  const t = token.toLowerCase()
  for (const [symbol, config] of Object.entries(network.tokens)) {
    if (config && config.address.toLowerCase() === t) return `${network.id}:${symbol}`
  }
  return `${network.id}:${t}`
}

const chain = (asset: string, name: string): AccountRef => ({ code: `chain:${asset}:${name}`, asset, normalSide: 'D' })
const merchant = (id: string, asset: string, name: string): AccountRef => ({
  code: `merchant:${id}:${asset}:${name}`,
  asset,
  normalSide: 'C',
  merchantId: id,
})

export const accounts = {
  incoming: (asset: string) => chain(asset, 'incoming'),
  quarantine: (asset: string) => chain(asset, 'quarantine'),
  payout: (asset: string) => chain(asset, 'payout'),
  unexplainedOutflow: (asset: string) => chain(asset, 'unexplained_outflow'),
  pendingAml: (id: string, asset: string) => merchant(id, asset, 'pending_aml'),
  available: (id: string, asset: string) => merchant(id, asset, 'available'),
  hold: (id: string, asset: string) => merchant(id, asset, 'hold'),
  payoutReserved: (id: string, asset: string) => merchant(id, asset, 'payout_reserved'),
  unattributed: (asset: string): AccountRef => ({ code: `suspense:${asset}:unattributed`, asset, normalSide: 'C' }),
  commission: (asset: string): AccountRef => ({ code: `revenue:${asset}:commission`, asset, normalSide: 'C' }),
  transactionFee: (asset: string): AccountRef => ({ code: `revenue:${asset}:transaction_fee`, asset, normalSide: 'C' }),
}
