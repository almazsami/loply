import type { Address } from 'viem'

import type { NetworkId, TokenSymbol } from './networks'

/**
 * Network-neutral interface from `docs/specs/chain-adapter-spec.md` §1. Stage 2a implements the
 * free reads only; keeper, confirmation and checkout methods arrive with the stages that use them.
 */

/** Money: integer minimal token units only. */
export type Units = bigint

/** `<network>:<mandates contract>:<mandate id>`, e.g. `polygon-amoy:0xAbC...:42`. */
export type MandateRef = string

/** Reason codes of `LoplyMandates.Reason`, in contract order. Append only: decoded by index. */
export const contractReasons = [
  'None',
  'Paused',
  'MandateNotFound',
  'MandateCancelled',
  'ChargesExhausted',
  'TokenNotAllowed',
  'MandateExpired',
  'PeriodLimitExceeded',
  'ZeroAmount',
  'AmountAboveCap',
  'InsufficientBalance',
  'InsufficientAllowance',
  'TransferFailed',
] as const

export type ChargeReason =
  | (typeof contractReasons)[number]
  | 'DelegateRevoked'
  | 'ChainUnavailable'
  | 'Unknown'

export type MandateState = {
  ref: MandateRef
  network: NetworkId
  id: bigint
  status: 'active' | 'cancelled'
  payer: Address
  token: { address: Address; symbol: TokenSymbol | null }
  price: Units
  capPerPeriod: Units
  /** Seconds. */
  period: number
  /** Null until the first charge opens a window. Unix seconds. */
  windowStart: number | null
  chargedInWindow: Units
  cyclesDone: number
  /** Null = unlimited. */
  maxCycles: number | null
  /** Unix seconds. */
  expiry: number
  /** The block all fields were read at, so they are mutually consistent. */
  blockNumber: bigint
}

export type ChargeRequest = { mandate: MandateRef; amount: Units; chargeRef: string }
export type ChargePreview = { req: ChargeRequest; ok: boolean; reason: ChargeReason }

export interface ChainAdapter {
  readonly network: NetworkId
  getMandate(ref: MandateRef): Promise<MandateState | null>
  previewCharges(reqs: ChargeRequest[]): Promise<ChargePreview[]>
}

/** The caller asked about something this adapter must not answer for. */
export class InvalidMandateRefError extends Error {
  override name = 'InvalidMandateRefError'
}

/** The node answers for a different chain than configured. Never serve data in this state. */
export class ChainMismatchError extends Error {
  override name = 'ChainMismatchError'
}

/** No configured node answered. */
export class ChainUnavailableError extends Error {
  override name = 'ChainUnavailableError'
}
