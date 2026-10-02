import { describe, expect, test } from 'bun:test'

import { chargeDueAt, nominalSeconds, onchainPeriodSeconds } from './periods'

const day = 86_400

describe('periods (ADR 0002)', () => {
  test('on-chain period: nominal minus tolerance, never under one day', () => {
    expect(onchainPeriodSeconds(nominalSeconds('monthly', null), 5 * day)).toBe(25 * day)
    expect(onchainPeriodSeconds(nominalSeconds('weekly', null), 5 * day)).toBe(2 * day)
    expect(onchainPeriodSeconds(nominalSeconds('daily', null), 5 * day)).toBe(day)
    expect(onchainPeriodSeconds(nominalSeconds('monthly', null), 0)).toBe(30 * day)
  })

  test('the shortest calendar period still exceeds its on-chain period', () => {
    // February: 28 days ≥ 25. A quarter: at least 89 days ≥ 85. A year: 365 ≥ 360.
    const feb = chargeDueAt(new Date('2027-01-28T10:00:00Z'), 1, 'monthly', 30 * day)
    expect(feb.getTime() - Date.parse('2027-01-28T10:00:00Z')).toBeGreaterThanOrEqual(28 * day * 1000)
    expect(28 * day).toBeGreaterThan(onchainPeriodSeconds(30 * day, 5 * day))
  })

  test('custom periods: one day to one year, integers', () => {
    expect(nominalSeconds('custom', day)).toBe(day)
    for (const bad of [null, 60, day - 1, 365 * day + 1, day + 0.5]) expect(() => nominalSeconds('custom', bad)).toThrow(RangeError)
  })

  test('monthly follows the calendar from the first charge and does not drift', () => {
    const first = new Date('2027-01-31T18:00:00Z')
    const dates = [0, 1, 2, 3, 12].map((n) => chargeDueAt(first, n, 'monthly', 30 * day).toISOString())
    expect(dates).toEqual([
      '2027-01-31T18:00:00.000Z',
      '2027-02-28T18:00:00.000Z',
      '2027-03-31T18:00:00.000Z',
      '2027-04-30T18:00:00.000Z',
      '2028-01-31T18:00:00.000Z',
    ])
    expect(chargeDueAt(new Date('2028-02-29T00:00:00Z'), 1, 'yearly', 365 * day).toISOString()).toBe('2029-02-28T00:00:00.000Z')
    expect(chargeDueAt(new Date('2027-11-30T00:00:00Z'), 1, 'quarterly', 90 * day).toISOString()).toBe('2028-02-29T00:00:00.000Z')
  })

  test('fixed periods add seconds', () => {
    const first = new Date('2027-01-01T00:00:00Z')
    expect(chargeDueAt(first, 2, 'daily', day).toISOString()).toBe('2027-01-03T00:00:00.000Z')
    expect(chargeDueAt(first, 1, 'custom', 2 * day).toISOString()).toBe('2027-01-03T00:00:00.000Z')
    expect(() => chargeDueAt(first, -1, 'daily', day)).toThrow(RangeError)
  })
})

describe('the calendar after a payment (ADR 0008)', async () => {
  const { scheduleAfter } = await import('./settlement')
  const anchor = { billingAnchorAt: new Date('2027-01-31T00:00:00Z'), billingAnchorCycle: 0 }
  test('on time or late, the next due date stays on the calendar (31 Jan → 28 Feb → 31 Mar)', () => {
    expect(scheduleAfter(anchor, 0, 'monthly', 30 * day).nextChargeAt.toISOString()).toBe('2027-02-28T00:00:00.000Z')
    expect(scheduleAfter(anchor, 1, 'monthly', 30 * day).nextChargeAt.toISOString()).toBe('2027-03-31T00:00:00.000Z')
  })
})

describe('retry window limit (ADR 0008)', async () => {
  const { maxRetryDays } = await import('./periods')
  test('no longer than the period tolerance, whole days, at most 30', () => {
    expect(maxRetryDays(30 * day, 25 * day)).toBe(5)
    expect(maxRetryDays(7 * day, 2 * day)).toBe(5)
    expect(maxRetryDays(day, day)).toBe(0)
    expect(maxRetryDays(365 * day, 300 * day)).toBe(30)
    expect(maxRetryDays(30 * day, 30 * day)).toBe(0)
  })
})
