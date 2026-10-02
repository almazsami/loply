import type { Tariff } from '../chains/networks'

/**
 * What a charge costs and who gets what, ADR 0004 and api-spec §3.1. Integers only: amounts in
 * cents for the plan, in minimal token units for the chain (a stablecoin cent is 10^(decimals-2)).
 *
 *   commission      = ceil(price × commissionPpm / 1e6) cents  (rounded up, owner 2026-10-02)
 *   transaction_fee = tariff.transactionFeeCents
 *   fee_bearer = customer: customer pays price + commission + fee, merchant gets price
 *   fee_bearer = merchant: customer pays price, merchant gets price − commission − fee
 */

export type FeeBearer = 'customer' | 'merchant'

export type Pricing = {
  price: bigint
  commission: bigint
  transactionFee: bigint
  /** What is charged from the customer's wallet. */
  amount: bigint
  merchantCredit: bigint
}

export class PricingError extends Error {
  override name = 'PricingError'
  constructor(
    readonly code: 'price_too_low' | 'amount_above_cap',
    message: string,
  ) {
    super(message)
  }
}

const ppmDenominator = 1_000_000n

export function priceInCents(priceCents: bigint, feeBearer: FeeBearer, tariff: Tariff): Pricing {
  if (typeof priceCents !== 'bigint' || priceCents <= 0n) throw new PricingError('price_too_low', 'price must be positive')
  const commission = (priceCents * BigInt(tariff.commissionPpm) + ppmDenominator - 1n) / ppmDenominator
  const transactionFee = BigInt(tariff.transactionFeeCents)
  const fees = commission + transactionFee
  const p: Pricing =
    feeBearer === 'customer'
      ? { price: priceCents, commission, transactionFee, amount: priceCents + fees, merchantCredit: priceCents }
      : { price: priceCents, commission, transactionFee, amount: priceCents, merchantCredit: priceCents - fees }
  if (p.merchantCredit <= 0n) throw new PricingError('price_too_low', 'the price does not cover the fees')
  // The contract caps one period at price × multiplier (ADR 0003); a charge above it can never pass.
  const cap = (priceCents * BigInt(tariff.capMultiplierBps)) / 10_000n
  if (p.amount > cap) throw new PricingError('amount_above_cap', 'with fees on top, the charge exceeds the mandate cap')
  return p
}

/** Cents → minimal units of a token with `decimals` (≥ 2: a cent must be representable). */
export function centsToUnits(p: Pricing, decimals: number): Pricing {
  if (!Number.isInteger(decimals) || decimals < 2) throw new RangeError('token must have at least 2 decimals')
  const k = 10n ** BigInt(decimals - 2)
  return {
    price: p.price * k,
    commission: p.commission * k,
    transactionFee: p.transactionFee * k,
    amount: p.amount * k,
    merchantCredit: p.merchantCredit * k,
  }
}

/** "4.00" → 400n. At most two decimals, no sign, no exponent: money comes as a string (api-spec §1). */
export function parseUsd(value: unknown): bigint | null {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,8})(\.[0-9]{1,2})?$/.test(value)) return null
  const [whole, frac = ''] = value.split('.')
  return BigInt(whole!) * 100n + BigInt(frac.padEnd(2, '0'))
}

/** Minimal units → "4.12", exact: never through a float. Trailing zeros beyond cents are trimmed. */
export function formatUnits(units: bigint, decimals: number): string {
  const negative = units < 0n
  const abs = negative ? -units : units
  const k = 10n ** BigInt(decimals)
  const whole = abs / k
  let frac = (abs % k).toString().padStart(decimals, '0').replace(/0+$/, '')
  if (frac.length < 2) frac = frac.padEnd(2, '0')
  return `${negative ? '-' : ''}${whole}.${frac}`
}

export const formatCents = (cents: bigint) => formatUnits(cents, 2)
