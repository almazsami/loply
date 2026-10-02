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

/** A block as the node saw it. The hash is what tells two forks at the same height apart. */
export type BlockRef = { number: bigint; hash: string }

/** The head and the newest block the network itself declares final (EVM: the `finalized` tag). */
export type ChainTip = {
  /** The most cautious answer across providers: lowest head, lowest finalized block. */
  latest: BlockRef
  finalized: BlockRef
  /** Highest finalized height any provider reported: finality "went back" only if even this did. */
  finalizedHighest: bigint
}

/** Decoded facts from the chain. Amounts in minimal token units; ids are the contract's ids. */
export type ChainEvent =
  | {
      kind: 'mandate_created'
      mandateId: bigint
      payer: Address
      token: Address
      price: Units
      capPerPeriod: Units
      period: number
      maxCycles: number
      expiry: number
      checkoutRef: string
    }
  | {
      kind: 'charged'
      mandateId: bigint
      payer: Address
      token: Address
      treasury: Address
      amount: Units
      cycle: number
      chargedInWindow: Units
      chargeRef: string
    }
  | { kind: 'charge_failed'; mandateId: bigint; chargeRef: string; reason: ChargeReason }
  | { kind: 'mandate_cancelled'; mandateId: bigint }
  | { kind: 'cap_updated'; mandateId: bigint; oldCap: Units; newCap: Units }
  | { kind: 'treasury_proposed'; newTreasury: Address; eta: bigint }
  | { kind: 'treasury_changed'; previousTreasury: Address; newTreasury: Address }
  /** Tokens reached a treasury in a transaction with no matching `Charged`: nobody's money yet. */
  | { kind: 'treasury_inflow'; token: Address; from: Address; to: Address; amount: Units }
  /** Tokens left a treasury. Only a planned sweep to our payout address explains it (ledger spec §3.2). */
  | { kind: 'treasury_outflow'; token: Address; from: Address; to: Address; amount: Units }
  /** Tokens left our payout address. Only a signed payout request explains it (ledger spec §3.2). */
  | { kind: 'payout_outflow'; token: Address; from: Address; to: Address; amount: Units }

export type Observed = {
  network: NetworkId
  /** Idempotency key, chain-adapter-spec §1. EVM: `txHash:logIndex`. */
  eventId: string
  tx: string
  block: BlockRef
  event: ChainEvent
}

export interface ChainAdapter {
  readonly network: NetworkId
  getMandate(ref: MandateRef): Promise<MandateState | null>
  previewCharges(reqs: ChargeRequest[]): Promise<ChargePreview[]>
  /** The payer's token balance and allowance to our contract, read at one block. Free. */
  payerFunds(token: Address, payer: Address): Promise<{ balance: Units; allowance: Units; blockNumber: bigint }>

  // Confirmation service. Every method throws ChainUnavailableError rather than answer partially.
  tip(): Promise<ChainTip>
  /** The canonical block at this height right now. */
  blockAt(number: bigint): Promise<BlockRef>
  /** Our events in [from, to], ordered by position in the chain. */
  events(from: bigint, to: bigint): Promise<Observed[]>
  /** Confirms the event against its transaction receipt; throws ChainUnavailableError otherwise. */
  verify(observed: Observed): Promise<void>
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
