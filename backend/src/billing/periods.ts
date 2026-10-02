/**
 * Billing periods (api-spec §3.1) and the on-chain protective minimum (ADR 0002).
 *
 * Schedule: monthly, quarterly and yearly follow the calendar from the first charge (31 Jan →
 * 28 Feb → 31 Mar), like a card subscription; daily, weekly and custom are fixed seconds. Every
 * charge date is computed from the first one, never from the previous charge, so a late charge
 * (retries) does not shift the customer's schedule.
 *
 * On chain: the mandate period is the nominal period minus the merchant's tolerance (default
 * 5 days), never under the contract's 1 day. The contract then refuses a second charge in the
 * same period, while a charge up to `tolerance` late still leaves room for the next one.
 */

export const periods = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly', 'custom'] as const
export type Period = (typeof periods)[number]

const day = 86_400

/** Contract `MIN_PERIOD` (LoplyMandates.sol). */
export const minOnchainPeriodSeconds = day

const nominal: Record<Exclude<Period, 'custom'>, number> = {
  daily: day,
  weekly: 7 * day,
  monthly: 30 * day,
  quarterly: 90 * day,
  yearly: 365 * day,
}

const calendarMonths: Partial<Record<Period, number>> = { monthly: 1, quarterly: 3, yearly: 12 }

/** Upper bound for custom periods: one year. The contract stores period as uint32. */
export const maxCustomPeriodSeconds = 365 * day

export function nominalSeconds(period: Period, customSeconds: number | null): number {
  if (period !== 'custom') return nominal[period]
  if (customSeconds === null || !Number.isInteger(customSeconds) || customSeconds < minOnchainPeriodSeconds || customSeconds > maxCustomPeriodSeconds) {
    throw new RangeError('period_custom_seconds must be an integer from 86400 (one day, the contract minimum) to 31536000')
  }
  return customSeconds
}

/** The period written into the mandate: nominal − tolerance, at least one day. */
export function onchainPeriodSeconds(nominalPeriod: number, toleranceSeconds: number): number {
  return Math.max(minOnchainPeriodSeconds, nominalPeriod - toleranceSeconds)
}

function addMonthsUtc(anchor: Date, months: number): Date {
  const y = anchor.getUTCFullYear()
  const m = anchor.getUTCMonth() + months
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  const d = new Date(anchor)
  d.setUTCDate(1)
  d.setUTCFullYear(y, m, Math.min(anchor.getUTCDate(), lastDay))
  return d
}

/** When charge number `cycle` (0 = the first, right after activation) is due. */
export function chargeDueAt(firstChargeAt: Date, cycle: number, period: Period, nominalPeriod: number): Date {
  if (!Number.isInteger(cycle) || cycle < 0) throw new RangeError('cycle must be a non-negative integer')
  const months = calendarMonths[period]
  if (months) return addMonthsUtc(firstChargeAt, cycle * months)
  return new Date(firstChargeAt.getTime() + cycle * nominalPeriod * 1000)
}

/**
 * The longest retry window (whole days) the contract allows without pushing the next charge back
 * (ADR 0008): a charge paid N days late opens its on-chain period N days late, and the next one
 * on the calendar must still fit. 0 for daily plans: the contract's minimum is a day.
 */
export function maxRetryDays(nominalPeriod: number, onchainPeriod: number): number {
  return Math.min(30, Math.max(0, Math.floor((nominalPeriod - onchainPeriod) / 86_400)))
}

export const defaultRetryDays = 3

