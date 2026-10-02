import { BaseError, decodeErrorResult, encodeFunctionData, ExecutionRevertedError, getAddress, type Address, type Hex } from 'viem'

import { loplyMandatesCheckoutAbi } from '../chains/evm/abi'
import { ChainUnavailableError } from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { visibleStatus } from './page'
import type { Call, SponsorWriter } from './sponsor-writer'

/**
 * The sponsor process (ADR 0005): the only holder of the sponsor key. Takes requests the public API
 * recorded, re-checks each with a free dry run, signs, stores the bytes, then sends. One
 * transaction in flight per network, so nonces never collide; a crash resends the stored bytes.
 */

/** Gas over the estimate for a sponsored mandate; the rest of the limit is a hard ceiling. */
const mandateGasMargin = 50_000n
/** Review #4: a wallet that burns gas in isValidSignature is refused, not paid for. */
export const maxSponsorGas = 400_000n
/** Do not send a signature that would expire while it waits in the mempool. */
const minDeadlineLeftSeconds = 60
/** A transaction pending this long is reported; replacing it is a person's call (stage 5 tail). */
const stuckAfterMs = 10 * 60_000

const sponsorErrorsAbi = [
  'InvalidSignature',
  'SignatureExpired',
  'InsufficientAllowance',
  'TokenNotAllowed',
  'InvalidPrice',
  'InvalidCap',
  'PeriodTooShort',
  'InvalidExpiry',
  'EnforcedPause',
].map((name) => ({ type: 'error', name, inputs: [] }) as const)
const nonceErrorAbi = [{ type: 'error', name: 'InvalidAccountNonce', inputs: [{ name: 'account', type: 'address' }, { name: 'currentNonce', type: 'uint256' }] }] as const

/** The contract's reason for a refused dry run; never the node's own text (it may quote an RPC URL). */
export function sponsorRevert(error: unknown): string {
  let e: unknown = error
  for (let i = 0; i < 8 && e; i++) {
    const data = (e as { data?: unknown }).data
    if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
      for (const abi of [sponsorErrorsAbi, nonceErrorAbi]) {
        try {
          return decodeErrorResult({ abi, data: data as Hex }).errorName
        } catch {
          // Try the next list.
        }
      }
    }
    e = (e as { cause?: unknown }).cause
  }
  return 'dry_run_failed'
}

type Request = {
  terms: { token: Address; price: string; capPerPeriod: string; period: number; maxCycles: number; expiry: number; checkoutRef: Hex }
  nonce: string
  deadline: number
  signature: Hex
  permit: { value: string; deadline: number; v: number; r: Hex; s: Hex } | null
}

export function sponsorCall(network: EvmNetwork, payer: Address, r: Request): Call {
  const t = r.terms
  const permit = r.permit
    ? { value: BigInt(r.permit.value), deadline: BigInt(r.permit.deadline), v: r.permit.v, r: r.permit.r, s: r.permit.s }
    : { value: 0n, deadline: 0n, v: 0, r: `0x${'0'.repeat(64)}` as Hex, s: `0x${'0'.repeat(64)}` as Hex }
  const data = encodeFunctionData({
    abi: loplyMandatesCheckoutAbi,
    functionName: 'createMandateWithSig',
    args: [
      payer,
      { token: t.token, price: BigInt(t.price), capPerPeriod: BigInt(t.capPerPeriod), period: t.period, maxCycles: t.maxCycles, expiry: t.expiry, checkoutRef: t.checkoutRef },
      BigInt(r.nonce),
      BigInt(r.deadline),
      r.signature,
      permit,
    ],
  })
  return { to: network.mandates!, data, value: 0n }
}

export function createSponsor(opts: { prisma: DbClient; network: EvmNetwork; writer: SponsorWriter; log?: (line: Record<string, unknown>) => void }) {
  const { prisma, network, writer } = opts
  const log = opts.log ?? ((line) => console.log(JSON.stringify({ service: 'sponsor', network: network.id, ...line })))

  const reject = (id: bigint, reason: string) => prisma.sponsoredTx.update({ where: { id }, data: { status: 'rejected', reason } })

  /** Signed or sent transactions first: they hold the nonce. Returns true while one is still pending. */
  async function resolveInFlight(now: Date): Promise<boolean> {
    const rows = await prisma.sponsoredTx.findMany({ where: { network: network.id, status: { in: ['signed', 'sent'] } }, orderBy: { id: 'asc' } })
    for (const row of rows) {
      if (row.status === 'signed') {
        await writer.broadcast(row.rawTx as Hex)
        await prisma.sponsoredTx.update({ where: { id: row.id }, data: { status: 'sent', sentAt: now } })
        return true
      }
      const receipt = await writer.receipt(row.txHash as Hex)
      if (receipt === null) {
        // Not mined yet: the same bytes again (harmless if the node has them).
        await writer.broadcast(row.rawTx as Hex).catch(() => undefined)
        if (row.sentAt && now.getTime() - row.sentAt.getTime() > stuckAfterMs) log({ level: 'alert', event: 'sponsor_tx_stuck', id: row.id.toString() })
        return true
      }
      const feeWei = receipt.gasUsed * receipt.effectiveGasPrice
      await prisma.$transaction([
        prisma.sponsoredTx.update({ where: { id: row.id }, data: { status: receipt.status === 'success' ? 'mined' : 'reverted', reason: receipt.status === 'success' ? null : 'reverted_onchain' } }),
        prisma.gasSpend.upsert({
          where: { txHash: row.txHash! },
          create: { network: network.id, txHash: row.txHash!, purpose: row.kind, gasUsed: receipt.gasUsed.toString(), effectiveGasPrice: receipt.effectiveGasPrice.toString(), feeWei: feeWei.toString() },
          update: {},
        }),
      ])
      if (receipt.status !== 'success') log({ level: 'alert', event: 'sponsor_tx_reverted', id: row.id.toString() })
    }
    return false
  }

  /** Takes the oldest request, checks it for free and, if it would pass, signs and sends it. */
  async function sendNext(now: Date): Promise<string | null> {
    const [row] = await prisma.sponsoredTx.findMany({ where: { network: network.id, status: 'requested' }, orderBy: { id: 'asc' }, take: 1 })
    if (!row) return null
    const m = await prisma.mandate.findUniqueOrThrow({ where: { id: row.mandateId } })
    if (visibleStatus(m, now) !== 'pending') return reject(row.id, 'not_pending').then(() => 'rejected')
    if (await prisma.chainHalt.findUnique({ where: { network: network.id } })) return 'halted'
    const payer = getAddress(row.payer)
    let call: Call
    let margin = 0n
    if (row.kind === 'sponsor_mandate') {
      const r = row.request as unknown as Request
      if (r.deadline < Math.floor(now.getTime() / 1000) + minDeadlineLeftSeconds) return reject(row.id, 'signature_expired').then(() => 'rejected')
      call = sponsorCall(network, payer, r)
      margin = mandateGasMargin
    } else {
      call = { to: payer, data: '0x', value: BigInt(row.valueWei!.toFixed(0)) }
    }
    try {
      await writer.simulate(call)
    } catch (error) {
      // Only a revert is the contract's answer; a timeout or a 429 is not, and must not cost the
      // payer one of their three attempts.
      const reverted = error instanceof BaseError && error.walk((e) => e instanceof ExecutionRevertedError) !== null
      if (!reverted) throw new ChainUnavailableError(`${network.id}: dry run failed`, { cause: error })
      const reason = sponsorRevert(error)
      log({ level: 'warn', event: 'sponsor_dry_run_refused', id: row.id.toString(), reason })
      return reject(row.id, reason).then(() => 'rejected')
    }
    let gas: bigint
    try {
      gas = (await writer.estimate(call)) + margin
    } catch (error) {
      const reverted = error instanceof BaseError && error.walk((e) => e instanceof ExecutionRevertedError) !== null
      if (!reverted) throw new ChainUnavailableError(`${network.id}: gas estimate failed`, { cause: error })
      return reject(row.id, 'gas_estimate_failed').then(() => 'rejected')
    }
    if (gas > maxSponsorGas) return reject(row.id, 'gas_too_high').then(() => 'rejected')
    const fees = await writer.fees()
    if ((await writer.nativeBalance()) < gas * fees.maxFeePerGas + call.value) {
      log({ level: 'alert', event: 'sponsor_out_of_gas' })
      return 'out_of_gas'
    }
    const nonce = await writer.pendingNonce()
    const signed = await writer.sign(call, nonce, gas, fees)
    // Stored before it exists anywhere else: a crash after this resends these very bytes.
    await prisma.sponsoredTx.update({
      where: { id: row.id },
      data: { status: 'signed', fromAddress: writer.address.toLowerCase(), nonce, gasLimit: gas.toString(), rawTx: signed.raw, txHash: signed.hash },
    })
    await writer.broadcast(signed.raw)
    await prisma.sponsoredTx.update({ where: { id: row.id }, data: { status: 'sent', sentAt: now } })
    log({ level: 'info', event: 'sponsor_sent', id: row.id.toString(), kind: row.kind, txHash: signed.hash })
    return 'sent'
  }

  async function tick(now = new Date()) {
    if (await resolveInFlight(now)) return 'in_flight'
    return (await sendNext(now)) ?? 'idle'
  }

  return { tick, resolveInFlight, sendNext }
}
