import { describe, expect, test } from 'bun:test'

import type { Tariff } from '../chains/networks'
import { centsToUnits, formatCents, formatUnits, parseUsd, priceInCents, PricingError } from './pricing'

const tariff: Tariff = { commissionPpm: 5_000, transactionFeeCents: 10, capMultiplierBps: 20_000 }

describe('pricing (ADR 0004)', () => {
  test('$4.00, customer pays fees: 4.12 = 4.00 + 0.02 + 0.10 (api-spec example)', () => {
    expect(priceInCents(400n, 'customer', tariff)).toEqual({ price: 400n, commission: 2n, transactionFee: 10n, amount: 412n, merchantCredit: 400n })
  })

  test('$4.00, merchant pays fees: customer pays 4.00, merchant gets 3.88', () => {
    expect(priceInCents(400n, 'merchant', tariff)).toEqual({ price: 400n, commission: 2n, transactionFee: 10n, amount: 400n, merchantCredit: 388n })
  })

  test('commission is rounded up to a whole cent', () => {
    expect(priceInCents(499n, 'customer', tariff).commission).toBe(3n) // 2.495 → 3
    expect(priceInCents(200n, 'customer', tariff).commission).toBe(1n) // exactly 1
    expect(priceInCents(201n, 'customer', tariff).commission).toBe(2n) // 1.005 → 2
    expect(priceInCents(1n, 'customer', { ...tariff, capMultiplierBps: 50_000, transactionFeeCents: 0 }).commission).toBe(1n)
    expect(priceInCents(100_000n, 'customer', tariff).commission).toBe(500n)
  })

  test('the parts always add up', () => {
    for (let cents = 11n; cents < 5_000n; cents += 7n) {
      for (const bearer of ['customer', 'merchant'] as const) {
        let p
        try {
          p = priceInCents(cents, bearer, tariff)
        } catch {
          continue
        }
        expect(p.amount).toBe(bearer === 'customer' ? p.price + p.commission + p.transactionFee : p.price)
        expect(p.amount).toBe(p.merchantCredit + p.commission + p.transactionFee)
      }
    }
  })

  test('a price that does not cover fees, or whose fees break the cap, is refused', () => {
    expect(() => priceInCents(10n, 'merchant', tariff)).toThrow(PricingError) // 0.10 − 0.01 − 0.10 < 0
    expect(() => priceInCents(0n, 'customer', tariff)).toThrow(PricingError)
    // $0.10 + 0.01 + 0.10 = 0.21 > cap 0.20
    try {
      priceInCents(10n, 'customer', tariff)
      throw new Error('expected a refusal')
    } catch (e) {
      expect((e as PricingError).code).toBe('amount_above_cap')
    }
    expect(priceInCents(11n, 'customer', tariff).amount).toBe(22n) // 0.11 + 0.01 + 0.10 = 0.22 = cap
  })

  test('cents become token units by decimals: 6 (USDT Polygon) and 18 (USDT BNB)', () => {
    const p = priceInCents(400n, 'customer', tariff)
    expect(centsToUnits(p, 6).amount).toBe(4_120_000n)
    expect(centsToUnits(p, 18).amount).toBe(4_120_000_000_000_000_000n)
    expect(() => centsToUnits(p, 1)).toThrow(RangeError)
  })
})

describe('money strings', () => {
  test('parse', () => {
    expect(parseUsd('4.00')).toBe(400n)
    expect(parseUsd('4')).toBe(400n)
    expect(parseUsd('4.5')).toBe(450n)
    expect(parseUsd('0.11')).toBe(11n)
    expect(parseUsd('999999999.99')).toBe(99_999_999_999n)
    for (const bad of ['4.001', '-4', '+4', '4e2', '04.00', '', ' 4', '1000000000', 4, 4.0, null, '4.', '.5']) {
      expect(parseUsd(bad)).toBeNull()
    }
  })
  test('format', () => {
    expect(formatCents(412n)).toBe('4.12')
    expect(formatCents(5n)).toBe('0.05')
    expect(formatUnits(4_120_000n, 6)).toBe('4.12')
    expect(formatUnits(4_123_400n, 6)).toBe('4.1234')
    expect(formatUnits(1n, 18)).toBe('0.000000000000000001')
    expect(formatUnits(36_810_000n, 6)).toBe('36.81')
  })
})
