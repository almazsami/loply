import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { formatUnits } from '../billing/pricing'
import { recordEvent } from '../webhooks/outbox'
import { type AccountRef, type Side, accounts, assetOf } from './accounts'

/**
 * Ledger, `docs/specs/ledger-and-aml-spec.md`. Double entry over the tables guarded in migration
 * `ledger`: the database itself refuses an unbalanced, overdrawn or rewritten record, so this code
 * only has to choose the right accounts.
 *
 * Money enters only from `chain_event` rows with status `final` (spec §3.1), one ledger transaction
 * per event, keyed by the event id. Whose money it is comes from a charge intent; a charge without a
 * matching intent, and any stray transfer, is parked in suspense for a person.
 */

type Tx = Prisma.TransactionClient
const txOptions = { timeout: 30_000, maxWait: 10_000 }

export type Line = { account: AccountRef; side: Side; amount: bigint }

export type Posting = {
  idempotencyKey: string
  kind: string
  asset: string
  chainEventId?: bigint
  chargeIntentId?: bigint
  treasurySweepId?: bigint
  details?: Record<string, unknown>
  lines: Line[]
}

export type ChargeIntentInput = {
  network: string
  chargeRef: string
  mandateId: bigint
  merchantId: string
  token: string
  amount: bigint
  merchantCredit: bigint
  commission: bigint
  transactionFee: bigint
  feeBearer: 'customer' | 'merchant'
}

export type PostReport = { network: string; halted: boolean; posted: number; suspense: number }

/** A reservation asked for more than the merchant has available. Nothing was written. */
export class InsufficientFundsError extends Error {
  override name = 'InsufficientFundsError'
}

/** The operation does not fit the record it refers to (wrong kind, already decided, unknown). */
export class LedgerStateError extends Error {
  override name = 'LedgerStateError'
}

/** Kinds that move money on our addresses. The rest are status, not money. */
const MONEY_KINDS = ['charged', 'treasury_inflow', 'treasury_outflow', 'payout_outflow'] as const

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
}

const units = (value: Prisma.Decimal | null): bigint => {
  if (value === null) throw new Error('money event without an amount')
  return BigInt(value.toFixed(0))
}

/** Writes one balanced ledger transaction inside `tx`; accounts are created on first use. */
export async function writePosting(tx: Tx, p: Posting) {
  for (const line of p.lines) {
    if (typeof line.amount !== 'bigint' || line.amount <= 0n) throw new RangeError(`${p.kind}: amounts must be positive bigint`)
    if (line.account.asset !== p.asset) throw new Error(`${p.kind}: account ${line.account.code} is not in ${p.asset}`)
  }
  const refs = [...new Map(p.lines.map((l) => [l.account.code, l.account])).values()]
  await tx.ledgerAccount.createMany({
    data: refs.map((a) => ({ code: a.code, asset: a.asset, normalSide: a.normalSide, merchantId: a.merchantId ?? null })),
    skipDuplicates: true,
  })
  const rows = await tx.ledgerAccount.findMany({ where: { code: { in: refs.map((a) => a.code) } } })
  const ids = new Map(rows.map((r) => [r.code, r.id]))
  // Every account of the posting is locked in id order now (spec §5). The commit-time balance check
  // locks per entry, in entry order; taking them here first keeps two postings from deadlocking.
  const accountIds = rows.map((r) => r.id)
  await tx.$executeRaw`SELECT id FROM ledger_account WHERE id = ANY(${accountIds}::bigint[]) ORDER BY id FOR UPDATE`
  const t = await tx.ledgerTransaction.create({
    data: {
      idempotencyKey: p.idempotencyKey,
      kind: p.kind,
      asset: p.asset,
      chainEventId: p.chainEventId,
      chargeIntentId: p.chargeIntentId,
      treasurySweepId: p.treasurySweepId,
      details: (p.details ?? {}) as Prisma.InputJsonValue,
    },
  })
  await tx.ledgerEntry.createMany({
    data: p.lines.map((l) => ({ transactionId: t.id, accountId: ids.get(l.account.code)!, side: l.side, amount: l.amount.toString() })),
  })
  return t
}

export type LedgerOptions = {
  prisma: DbClient
  networks: Pick<EvmNetwork, 'id' | 'tokens' | 'treasuries' | 'payouts'>[]
  log?: (line: Record<string, unknown>) => void
}

export function createLedger(options: LedgerOptions) {
  const { prisma } = options
  // Logs carry ids and outcomes only: no addresses, no amounts (CLAUDE.md §4).
  const log = options.log ?? ((line) => console.log(JSON.stringify({ service: 'ledger', ...line })))
  const byId = new Map(options.networks.map((n) => [n.id as string, n]))

  function network(id: string) {
    const n = byId.get(id)
    if (!n) throw new Error(`ledger: unknown network ${id}`)
    return n
  }

  /** `db`: the keeper writes the intent in the same transaction as its charge attempt. */
  async function createChargeIntent(input: ChargeIntentInput, db: Tx | DbClient = prisma) {
    for (const key of ['mandateId', 'amount', 'merchantCredit', 'commission', 'transactionFee'] as const) {
      if (typeof input[key] !== 'bigint') throw new TypeError(`${key} must be a bigint`)
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(input.chargeRef)) throw new RangeError('chargeRef must be bytes32 hex')
    return db.chargeIntent.create({
      data: {
        network: input.network,
        chargeRef: input.chargeRef.toLowerCase(),
        mandateId: input.mandateId.toString(),
        merchantId: input.merchantId,
        token: input.token.toLowerCase(),
        amount: input.amount.toString(),
        merchantCredit: input.merchantCredit.toString(),
        commission: input.commission.toString(),
        transactionFee: input.transactionFee.toString(),
        feeBearer: input.feeBearer,
      },
    })
  }

  type Event = Awaited<ReturnType<typeof pendingEvents>>[number]

  function pendingEvents(networkId: string, limit: number) {
    return prisma.chainEvent.findMany({
      where: { network: networkId, status: 'final', kind: { in: [...MONEY_KINDS] }, ledger: { is: null } },
      orderBy: [{ blockNumber: 'asc' }, { id: 'asc' }],
      take: limit,
    })
  }

  /** Why a charge is not credited to a merchant, or null when it matches its intent exactly. */
  async function chargeMismatch(tx: Tx, e: Event) {
    const payload = e.payload as { chargeRef?: string }
    const chargeRef = (payload.chargeRef ?? '').toLowerCase()
    const intent = await tx.chargeIntent.findUnique({
      where: { network_chargeRef: { network: e.network, chargeRef } },
      include: { ledger: { select: { id: true } } },
    })
    const treasury = ((e.payload as { treasury?: string }).treasury ?? '').toLowerCase()
    if (!network(e.network).treasuries.some((t) => t.toLowerCase() === treasury)) return { reason: 'unknown_treasury' as const, intent }
    if (!intent) return { reason: 'no_intent' as const, intent: null }
    if (intent.ledger) return { reason: 'intent_used' as const, intent }
    if (e.mandateId === null || !intent.mandateId.equals(e.mandateId)) return { reason: 'mandate_mismatch' as const, intent }
    if ((e.token ?? '').toLowerCase() !== intent.token) return { reason: 'token_mismatch' as const, intent }
    if (!intent.amount.equals(e.amount ?? -1)) return { reason: 'amount_mismatch' as const, intent }
    return { reason: null, intent }
  }

  async function postEvent(e: Event): Promise<'posted' | 'suspense' | 'duplicate'> {
    const asset = assetOf(network(e.network), e.token ?? '')
    const amount = units(e.amount)
    const key = `chain_event:${e.id}`
    try {
      return await prisma.$transaction(async (tx) => {
        if (e.kind === 'charged') {
          const { reason, intent } = await chargeMismatch(tx, e)
          if (reason === null && intent) {
            const lines: Line[] = [{ account: accounts.incoming(asset), side: 'D', amount }]
            const credit = (account: AccountRef, value: Prisma.Decimal) => {
              if (!value.isZero()) lines.push({ account, side: 'C', amount: units(value) })
            }
            credit(accounts.pendingAml(intent.merchantId, asset), intent.merchantCredit)
            credit(accounts.commission(asset), intent.commission)
            credit(accounts.transactionFee(asset), intent.transactionFee)
            await writePosting(tx, {
              idempotencyKey: key,
              kind: 'charge',
              asset,
              chainEventId: e.id,
              chargeIntentId: intent.id,
              details: { merchantId: intent.merchantId, feeBearer: intent.feeBearer },
              lines,
            })
            return 'posted' as const
          }
          await park(tx, e, asset, amount, 'charge_unmatched', { reason, chargeIntentId: intent?.id.toString() ?? null })
          return 'suspense' as const
        }
        if (e.kind === 'treasury_outflow') return outflow(tx, e, asset, amount)
        if (e.kind === 'payout_outflow') return payoutOutflow(tx, e, asset, amount)
        await park(tx, e, asset, amount, 'treasury_inflow', {})
        return 'suspense' as const
      }, txOptions)
    } catch (error) {
      // Another worker posted the same event first: the database kept one copy.
      if (isUniqueViolation(error)) return 'duplicate'
      throw error
    }
  }

  /**
   * Tokens left a treasury. Booked as a sweep only when they went to our payout address in exactly
   * the amount of an open plan; anything else is theft or a mistake: the network halts (spec §3.2).
   */
  async function outflow(tx: Tx, e: Event, asset: string, amount: bigint): Promise<'posted' | 'suspense'> {
    const t = e.payload as { from?: string; to?: string }
    const from = (t.from ?? '').toLowerCase()
    const to = (t.to ?? '').toLowerCase()
    const ours = network(e.network).payouts.some((p) => p.toLowerCase() === to)
    const sweep = ours
      ? await tx.treasurySweep.findFirst({
          where: { network: e.network, asset, token: (e.token ?? '').toLowerCase(), fromAddress: from, toAddress: to, amount: amount.toString(), ledger: { is: null }, cancel: { is: null } },
          orderBy: { id: 'asc' },
        })
      : null
    if (sweep) {
      await writePosting(tx, {
        idempotencyKey: `chain_event:${e.id}`,
        kind: 'sweep',
        asset,
        chainEventId: e.id,
        treasurySweepId: sweep.id,
        details: { sweepId: sweep.id.toString() },
        lines: [
          { account: accounts.payout(asset), side: 'D', amount },
          { account: accounts.incoming(asset), side: 'C', amount },
        ],
      })
      return 'posted'
    }
    // Book what left, from the free treasury money first, then from quarantine, so the ledger keeps
    // matching the chain while a person investigates. Money that reached our own payout address is
    // still ours and booked there; only who signed it is unexplained.
    const destination = ours ? accounts.payout(asset) : accounts.unexplainedOutflow(asset)
    const incoming = accounts.incoming(asset)
    const quarantine = accounts.quarantine(asset)
    const have = await lockBalances(tx, [incoming, quarantine])
    const fromIncoming = amount < have.get(incoming.code)! ? amount : have.get(incoming.code)!
    const fromQuarantine = amount - fromIncoming
    const details = { reason: ours ? 'no_matching_sweep' : 'not_our_payout_address', chainEventId: e.id.toString(), txHash: e.txHash }
    if (fromQuarantine <= have.get(quarantine.code)!) {
      const lines: Line[] = [{ account: destination, side: 'D', amount }]
      if (fromIncoming > 0n) lines.push({ account: incoming, side: 'C', amount: fromIncoming })
      if (fromQuarantine > 0n) lines.push({ account: quarantine, side: 'C', amount: fromQuarantine })
      await writePosting(tx, { idempotencyKey: `chain_event:${e.id}`, kind: 'unexplained_outflow', asset, chainEventId: e.id, details, lines })
    }
    // More left than the ledger holds: the ledger already disagrees with the chain. No posting; the
    // halt runbook has a person add the compensating entry before clearing the halt.
    // An outflow larger than the ledger holds stays unposted and halts again after every clearing
    // until a person adds the compensating entry; its incident is written once.
    await tx.ledgerIncident.createMany({ data: [{ network: e.network, kind: 'unexplained_outflow', chainEventId: e.id, details }], skipDuplicates: true })
    await tx.chainHalt.createMany({ data: [{ network: e.network, reason: 'unexplained_outflow', details }], skipDuplicates: true })
    log({ level: 'alert', event: 'halted', reason: 'unexplained_outflow', network: e.network, chainEventId: e.id.toString() })
    return 'suspense'
  }

  /**
   * Tokens left our payout address (spec §3.2). Booked as the merchant's withdrawal only when it is
   * the very transaction we signed for an open payout, to its address, token and amount:
   * payout_reserved → chain:payout. Anything else halts the network, as for a treasury.
   */
  async function payoutOutflow(tx: Tx, e: Event, asset: string, amount: bigint): Promise<'posted' | 'suspense'> {
    const t = e.payload as { from?: string; to?: string }
    const from = (t.from ?? '').toLowerCase()
    const to = (t.to ?? '').toLowerCase()
    const p = await tx.payout.findFirst({ where: { network: e.network, txHash: e.txHash.toLowerCase(), status: { in: ['signed', 'sent'] }, ledgerTxId: null } })
    const matches =
      p !== null &&
      p.asset === asset &&
      p.tokenAddress === (e.token ?? '').toLowerCase() &&
      p.address === to &&
      p.fromAddress === from &&
      BigInt(p.amount.toFixed(0)) === amount
    if (p && matches) {
      const posting = await writePosting(tx, {
        idempotencyKey: `chain_event:${e.id}`,
        kind: 'payout',
        asset,
        chainEventId: e.id,
        details: { payoutId: p.id, merchantId: p.merchantId },
        lines: [
          { account: accounts.payoutReserved(p.merchantId, asset), side: 'D', amount },
          { account: accounts.payout(asset), side: 'C', amount },
        ],
      })
      const done = await tx.payout.update({ where: { id: p.id }, data: { status: 'completed', ledgerTxId: posting.id, completedAt: new Date() } })
      const decimals = (Object.values(network(e.network).tokens).find((x) => x?.address.toLowerCase() === p.tokenAddress)?.decimals ?? 0)
      await recordEvent(tx, {
        merchantId: p.merchantId,
        type: 'payout.completed',
        dedupKey: `payout.completed:${p.id}`,
        data: payoutData(done, decimals, (network(e.network) as { chain?: string }).chain ?? e.network),
      })
      return 'posted'
    }
    const details = { reason: p ? 'payout_mismatch' : 'no_payout', chainEventId: e.id.toString(), txHash: e.txHash }
    const payout = accounts.payout(asset)
    const have = (await lockBalances(tx, [payout])).get(payout.code)!
    if (amount <= have) {
      await writePosting(tx, {
        idempotencyKey: `chain_event:${e.id}`,
        kind: 'unexplained_outflow',
        asset,
        chainEventId: e.id,
        details,
        lines: [
          { account: accounts.unexplainedOutflow(asset), side: 'D', amount },
          { account: payout, side: 'C', amount },
        ],
      })
    }
    await tx.ledgerIncident.createMany({ data: [{ network: e.network, kind: 'unexplained_outflow', chainEventId: e.id, details }], skipDuplicates: true })
    await tx.chainHalt.createMany({ data: [{ network: e.network, reason: 'unexplained_outflow', details }], skipDuplicates: true })
    log({ level: 'alert', event: 'halted', reason: 'unexplained_payout_outflow', network: e.network, chainEventId: e.id.toString() })
    return 'suspense'
  }

  /**
   * Plans the daily sweep of one asset (spec §3.2): what the payout address lacks to cover every
   * merchant's available and reserved money, capped by the free treasury money. Returns the plan
   * for the signer, or null when nothing is owed. One open plan per asset at a time.
   */
  async function planSweep(networkId: string, symbol: string) {
    const n = network(networkId)
    const token = (n.tokens as Record<string, { address: string } | undefined>)[symbol]
    if (!token) throw new LedgerStateError(`${networkId}: no token ${symbol}`)
    if (n.treasuries.length !== 1) throw new LedgerStateError(`${networkId}: sweep needs exactly one treasury, plan it by hand`)
    if (n.payouts.length === 0) throw new LedgerStateError(`${networkId}: no payout address configured`)
    const asset = assetOf(n, token.address)
    if (await prisma.chainHalt.findUnique({ where: { network: networkId } })) throw new LedgerStateError(`${networkId} is halted: no sweeps until a person clears it`)
    return prisma.$transaction(async (tx) => {
      // Two planners for the same asset queue up here instead of both planning the same money.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sweep:${asset}`}))`
      const open = await tx.treasurySweep.findFirst({ where: { asset, ledger: { is: null }, cancel: { is: null } } })
      if (open) throw new LedgerStateError(`${asset}: sweep ${open.id} is still open; wait for it or cancel it`)
      const [owed] = await tx.$queryRaw<{ total: Prisma.Decimal | null }[]>`
        SELECT SUM(CASE WHEN e.side = a.normal_side THEN e.amount ELSE -e.amount END) AS total
        FROM ledger_entry e JOIN ledger_account a ON a.id = e.account_id
        WHERE a.asset = ${asset} AND a.merchant_id IS NOT NULL
          AND (a.code LIKE '%:available' OR a.code LIKE '%:payout_reserved')`
      const need = BigInt((owed?.total ?? new Prisma.Decimal(0)).toFixed(0)) - (await balance(accounts.payout(asset).code, tx))
      const free = await balance(accounts.incoming(asset).code, tx)
      const amount = need < free ? need : free
      if (amount <= 0n) return null
      return tx.treasurySweep.create({
        data: {
          network: networkId,
          asset,
          token: token.address.toLowerCase(),
          fromAddress: n.treasuries[0]!.toLowerCase(),
          toAddress: n.payouts[0]!.toLowerCase(),
          amount: amount.toString(),
        },
      })
    }, txOptions)
  }

  /** Withdraws a plan that will not be sent. An outflow matching only a cancelled plan halts the network. */
  async function cancelSweep(sweepId: bigint, reason: string) {
    const sweep = await prisma.treasurySweep.findUnique({ where: { id: sweepId }, include: { ledger: { select: { id: true } } } })
    if (!sweep) throw new LedgerStateError(`no sweep ${sweepId}`)
    if (sweep.ledger) throw new LedgerStateError(`sweep ${sweepId} is already on chain`)
    await prisma.treasurySweepCancel.createMany({ data: [{ sweepId, reason }], skipDuplicates: true })
  }

  /** Money is on the treasury but nobody's yet: suspense, and an incident for a person. */
  async function park(tx: Tx, e: Event, asset: string, amount: bigint, kind: string, details: Record<string, unknown>) {
    await writePosting(tx, {
      idempotencyKey: `chain_event:${e.id}`,
      kind,
      asset,
      chainEventId: e.id,
      details,
      lines: [
        { account: accounts.incoming(asset), side: 'D', amount },
        { account: accounts.unattributed(asset), side: 'C', amount },
      ],
    })
    // skipDuplicates: a unique conflict must only ever mean "this event is already posted".
    await tx.ledgerIncident.createMany({
      data: [{ network: e.network, kind, chainEventId: e.id, details: { ...details, chainEventId: e.id.toString(), txHash: e.txHash } }],
      skipDuplicates: true,
    })
  }

  /** Posts every final money event of a network not yet in the ledger. Safe to run any number of times. */
  async function postFinalEvents(networkId: string, batch = 500): Promise<PostReport> {
    network(networkId)
    const report: PostReport = { network: networkId, halted: false, posted: 0, suspense: 0 }
    // A halted network waits for a person (runbooks/confirmation-halt.md), money included.
    if (await prisma.chainHalt.findUnique({ where: { network: networkId } })) {
      report.halted = true
      return report
    }
    for (;;) {
      const events = await pendingEvents(networkId, batch)
      for (const e of events) {
        const outcome = await postEvent(e)
        if (outcome === 'posted') report.posted++
        if (outcome === 'suspense') {
          report.suspense++
          log({ level: 'alert', event: 'suspense', network: networkId, chainEventId: e.id.toString(), kind: e.kind })
          // An unexplained outflow halted the network: nothing after it moves until a person looks.
          if (e.kind === 'treasury_outflow' || e.kind === 'payout_outflow') {
            report.halted = true
            return report
          }
        }
      }
      if (events.length < batch) return report
    }
  }

  /**
   * Locks the accounts in id order (spec §5), so two operations on the same balances queue up
   * instead of deadlocking, and returns their balances as seen after the lock.
   */
  async function lockBalances(tx: Tx, refs: AccountRef[]) {
    await tx.ledgerAccount.createMany({
      data: refs.map((a) => ({ code: a.code, asset: a.asset, normalSide: a.normalSide, merchantId: a.merchantId ?? null })),
      skipDuplicates: true,
    })
    const codes = refs.map((a) => a.code)
    await tx.$executeRaw`SELECT id FROM ledger_account WHERE code = ANY(${codes}) ORDER BY id FOR UPDATE`
    const out = new Map<string, bigint>()
    for (const code of codes) out.set(code, await balance(code, tx))
    return out
  }

  /** Runs `write` once per idempotency key; a repeat returns 'duplicate' and writes nothing. */
  async function once(key: string, write: (tx: Tx) => Promise<void>): Promise<'done' | 'duplicate'> {
    try {
      return await prisma.$transaction(async (tx) => {
        if (await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: key } })) return 'duplicate' as const
        await write(tx)
        return 'done' as const
      }, txOptions)
    } catch (error) {
      if (isUniqueViolation(error)) return 'duplicate'
      throw error
    }
  }

  /** The merchant's share and the whole amount of a credited charge (spec §3.2). */
  async function chargeOf(tx: Tx, chargeTxId: bigint) {
    const t = await tx.ledgerTransaction.findUnique({ where: { id: chargeTxId }, include: { entries: { include: { account: true } } } })
    if (!t || t.kind !== 'charge') throw new LedgerStateError(`ledger transaction ${chargeTxId} is not a credited charge`)
    const credit = t.entries.find((e) => e.side === 'C' && e.account.code.endsWith(':pending_aml'))
    const debit = t.entries.find((e) => e.side === 'D' && e.account.code.endsWith(':incoming'))
    if (!credit || !debit || !credit.account.merchantId) throw new LedgerStateError(`charge ${chargeTxId} has no merchant share`)
    return { asset: t.asset, merchantId: credit.account.merchantId, merchantShare: units(credit.amount), total: units(debit.amount) }
  }

  /**
   * AML result for one credited charge (spec §3.2, §6). Pass: pending → available. Fail: the merchant
   * share goes on hold and the whole charge, our fees included, into quarantine. One decision per
   * charge; stage 6 calls this from the provider, until then nothing leaves pending_aml.
   */
  async function amlDecision(chargeTxId: bigint, result: 'pass' | 'fail', details: Record<string, unknown> = {}) {
    const outcome = await once(`aml:${chargeTxId}`, async (tx) => {
      const c = await chargeOf(tx, chargeTxId)
      const pending = accounts.pendingAml(c.merchantId, c.asset)
      await lockBalances(tx, [pending])
      const lines: Line[] = [
        { account: pending, side: 'D', amount: c.merchantShare },
        {
          account: result === 'pass' ? accounts.available(c.merchantId, c.asset) : accounts.hold(c.merchantId, c.asset),
          side: 'C',
          amount: c.merchantShare,
        },
      ]
      await writePosting(tx, { idempotencyKey: `aml:${chargeTxId}`, kind: `aml_${result}`, asset: c.asset, details: { ...details, chargeTxId: chargeTxId.toString() }, lines })
      if (result === 'fail') {
        await writePosting(tx, {
          idempotencyKey: `quarantine:${chargeTxId}`,
          kind: 'quarantine',
          asset: c.asset,
          details: { chargeTxId: chargeTxId.toString() },
          lines: [
            { account: accounts.quarantine(c.asset), side: 'D', amount: c.total },
            { account: accounts.incoming(c.asset), side: 'C', amount: c.total },
          ],
        })
      }
    })
    if (outcome === 'duplicate') {
      // Repeating the same decision is harmless; a different one for a decided charge is a bug.
      const earlier = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { idempotencyKey: `aml:${chargeTxId}` } })
      if (earlier.kind !== `aml_${result}`) throw new LedgerStateError(`charge ${chargeTxId} already has ${earlier.kind}`)
    }
    return outcome
  }

  /** A person cleared a held charge (spec §7): hold → available, quarantine → incoming. */
  async function releaseHold(chargeTxId: bigint, details: { decidedBy: string; reason: string }) {
    return once(`hold_release:${chargeTxId}`, async (tx) => {
      const decision = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: `aml:${chargeTxId}` } })
      if (decision?.kind !== 'aml_fail') throw new LedgerStateError(`charge ${chargeTxId} is not on hold`)
      const c = await chargeOf(tx, chargeTxId)
      await writePosting(tx, {
        idempotencyKey: `hold_release:${chargeTxId}`,
        kind: 'hold_release',
        asset: c.asset,
        details: { ...details, chargeTxId: chargeTxId.toString() },
        lines: [
          { account: accounts.hold(c.merchantId, c.asset), side: 'D', amount: c.merchantShare },
          { account: accounts.available(c.merchantId, c.asset), side: 'C', amount: c.merchantShare },
        ],
      })
      await writePosting(tx, {
        idempotencyKey: `unquarantine:${chargeTxId}`,
        kind: 'unquarantine',
        asset: c.asset,
        details: { chargeTxId: chargeTxId.toString() },
        lines: [
          { account: accounts.incoming(c.asset), side: 'D', amount: c.total },
          { account: accounts.quarantine(c.asset), side: 'C', amount: c.total },
        ],
      })
    })
  }

  /**
   * Reserves money for a payout request (spec §3.2): available → payout_reserved. Reads the balance
   * under a row lock and refuses with InsufficientFundsError when it is short (spec §5).
   */
  async function reservePayout(input: { requestId: string; merchantId: string; asset: string; amount: bigint }) {
    if (typeof input.amount !== 'bigint' || input.amount <= 0n) throw new RangeError('amount must be a positive bigint')
    // Request ids come from merchants (stage 5): scoped by merchant, so one cannot collide with another.
    const key = `payout_reserve:${input.merchantId}:${input.requestId}`
    const outcome = await once(key, async (tx) => {
      const available = accounts.available(input.merchantId, input.asset)
      const have = (await lockBalances(tx, [available])).get(available.code)!
      if (have < input.amount) throw new InsufficientFundsError(`payout request ${input.requestId}: not enough available`)
      await writePosting(tx, {
        idempotencyKey: key,
        kind: 'payout_reserve',
        asset: input.asset,
        details: { requestId: input.requestId, merchantId: input.merchantId },
        lines: [
          { account: available, side: 'D', amount: input.amount },
          { account: accounts.payoutReserved(input.merchantId, input.asset), side: 'C', amount: input.amount },
        ],
      })
    })
    if (outcome === 'duplicate') {
      // A retry is harmless; the same id with another amount or asset is a client bug, not a retry.
      const earlier = await prisma.ledgerTransaction.findUniqueOrThrow({ where: { idempotencyKey: key }, include: { entries: true } })
      const amount = units(earlier.entries.find((x) => x.side === 'C')!.amount)
      if (earlier.asset !== input.asset || amount !== input.amount) throw new LedgerStateError(`payout request ${input.requestId} exists with other terms`)
    }
    return outcome
  }

  /** Returns a reservation to available; only for a reservation that exists and was not cancelled. */
  async function cancelPayout(merchantId: string, requestId: string) {
    return once(`payout_cancel:${merchantId}:${requestId}`, async (tx) => {
      const r = await tx.ledgerTransaction.findUnique({ where: { idempotencyKey: `payout_reserve:${merchantId}:${requestId}` }, include: { entries: { include: { account: true } } } })
      const credit = r?.entries.find((e) => e.side === 'C')
      if (!r || !credit) throw new LedgerStateError(`no payout reservation ${requestId}`)
      await writePosting(tx, {
        idempotencyKey: `payout_cancel:${merchantId}:${requestId}`,
        kind: 'payout_cancel',
        asset: r.asset,
        details: { requestId, merchantId },
        lines: [
          { account: accounts.payoutReserved(merchantId, r.asset), side: 'D', amount: units(credit.amount) },
          { account: accounts.available(merchantId, r.asset), side: 'C', amount: units(credit.amount) },
        ],
      })
    })
  }

  /** Balance on the account's normal side, in minimal units. */
  async function balance(code: string, db: Tx | DbClient = prisma): Promise<bigint> {
    const account = await db.ledgerAccount.findUnique({ where: { code } })
    if (!account) return 0n
    const rows = await db.ledgerEntry.groupBy({ by: ['side'], where: { accountId: account.id }, _sum: { amount: true } })
    let total = 0n
    for (const r of rows) {
      const v = BigInt((r._sum.amount ?? new Prisma.Decimal(0)).toFixed(0))
      total += r.side === account.normalSide ? v : -v
    }
    return total
  }

  return { createChargeIntent, postFinalEvents, amlDecision, releaseHold, reservePayout, cancelPayout, planSweep, cancelSweep, balance }
}

export type Ledger = ReturnType<typeof createLedger>

/** A payout as the API and its webhooks show it (api-spec §3.4); `chain` is the API's network name. */
export function payoutData(p: Prisma.PayoutGetPayload<object>, decimals: number, chain: string) {
  return {
    payout_id: p.id,
    status: p.status,
    network: chain,
    token: p.token,
    amount: formatUnits(BigInt(p.amount.toFixed(0)), decimals),
    address: p.address,
    tx_hash: p.txHash,
    failure_reason: p.status === 'failed' || p.status === 'rejected' ? p.reason : null,
    created_at: p.createdAt.toISOString(),
    completed_at: p.completedAt?.toISOString() ?? null,
  }
}
