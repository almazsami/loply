import type { BlockRef, ChainAdapter, ChainEvent, Observed } from '../chains/adapter'
import { ChainUnavailableError } from '../chains/adapter'
import { UnknownTreasuryError } from '../chains/evm/evm-reader'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'

/**
 * Confirmation service, `docs/specs/confirmation-service-spec.md`. Turns chain logs into
 * `chain_event` rows exactly once per fork, and marks them final only from a second read of blocks
 * the network itself declares final.
 *
 * Two cursors per network:
 * - `seen` follows the head. Rows it writes are `seen`: shown as "confirming", never money.
 * - `final` follows the `finalized` block and re-reads that range. A row becomes `final` only if
 *   this second read returns it; a `seen` row it does not return was reorged away. The second read
 *   also catches a log a lagging public node left out the first time.
 *
 * Every range is one database transaction: rows and the cursor move together or not at all, and the
 * cursor moves only by compare-and-set, so two workers cannot both advance it.
 */

export type ConfirmationReport =
  | { halted: string }
  | {
      halted: null
      seen: { from: bigint; to: bigint; inserted: number } | null
      final: { from: bigint; to: bigint; finalized: number; reverted: number } | null
      reorg: boolean
      /** Both cursors reached the tip this run saw. A live chain always has a newer block. */
      caughtUp: boolean
      /** Blocks between the final cursor and the chain head; alert when this keeps growing. */
      lag: bigint
    }

export type ConfirmationOptions = {
  prisma: DbClient
  adapter: ChainAdapter
  /** First block that can hold our events (the contract deployment block). */
  startBlock: bigint
  /** Blocks per read, spec §2: public nodes fail on wide `eth_getLogs`. */
  maxRange?: bigint
  log?: (line: Record<string, unknown>) => void
  /**
   * Reads for the `seen` pass (display only, never money): one fast provider. Defaults to `adapter`.
   * Keeps the second provider's paid-or-limited quota for the final pass.
   */
  seenAdapter?: ChainAdapter
  /** Alert when the final cursor trails the head by more blocks than this (spec §5). */
  lagAlertBlocks?: bigint
  /** Test-only: runs inside the database transaction just before it commits. */
  beforeCommit?: (phase: 'seen' | 'final') => Promise<void>
}

class CursorMovedError extends Error {
  override name = 'CursorMovedError'
}

type Tx = Prisma.TransactionClient
/** Prisma's default of 5 s is too short for a busy range; a timeout only rolls back and retries. */
const txOptions = { timeout: 30_000, maxWait: 10_000 }

export function createConfirmationService(options: ConfirmationOptions) {
  const { prisma, adapter, startBlock } = options
  const network = adapter.network
  const fast = options.seenAdapter ?? adapter
  if (fast.network !== network) throw new Error('seenAdapter must be for the same network')
  const maxRange = options.maxRange ?? 1000n
  // Logs carry network and block positions only: no addresses, no amounts (CLAUDE.md §4).
  const log = options.log ?? ((line) => console.log(JSON.stringify(json({ service: 'confirmations', network, ...line }))))
  if (maxRange < 1n) throw new RangeError('maxRange must be positive')

  async function halt(reason: string, details: Record<string, unknown>) {
    await prisma.$transaction([
      prisma.chainHalt.createMany({ data: [{ network, reason, details: json(details) }], skipDuplicates: true }),
      prisma.chainIncident.create({ data: { network, kind: reason, details: json(details) } }),
    ])
    log({ level: 'alert', event: 'halted', reason, ...details })
    return { halted: reason } as const
  }

  async function cursors(): Promise<{ seen: BlockRef; final: BlockRef }> {
    const rows = await prisma.chainCursor.findMany({ where: { network } })
    let seen = rows.find((r) => r.kind === 'seen')
    let final = rows.find((r) => r.kind === 'final')
    if (!seen || !final) {
      // Start just before the deployment block; its hash lets the first run notice a reorg too.
      // Read from the fast provider: the final pass re-checks this block with every provider anyway.
      const origin = startBlock > 0n ? await fast.blockAt(startBlock - 1n) : { number: -1n, hash: '0x' }
      const data = { network, blockNumber: origin.number, blockHash: origin.hash }
      await prisma.chainCursor.createMany({
        data: [
          { ...data, kind: 'seen' },
          { ...data, kind: 'final' },
        ],
        skipDuplicates: true,
      })
      return cursors()
    }
    return {
      seen: { number: seen.blockNumber, hash: seen.blockHash },
      final: { number: final.blockNumber, hash: final.blockHash },
    }
  }

  async function isCanonical(ref: BlockRef, head: BlockRef, source: ChainAdapter) {
    if (ref.number < 0n) return true
    // A reorg to a shorter chain: the height we stopped at does not exist (yet) on the new fork.
    if (ref.number > head.number) return false
    return (await source.blockAt(ref.number)).hash === ref.hash
  }

  async function moveCursor(tx: Tx, kind: 'seen' | 'final', from: BlockRef, to: BlockRef) {
    const moved = await tx.chainCursor.updateMany({
      where: { network, kind, blockNumber: from.number, blockHash: from.hash },
      data: { blockNumber: to.number, blockHash: to.hash },
    })
    if (moved.count !== 1) throw new CursorMovedError(`${network}: ${kind} cursor moved under us`)
  }

  /** Reads [cursor+1, limit] and returns the range end as the node sees it now. */
  async function readRange(cursor: BlockRef, limit: bigint, source: ChainAdapter) {
    const from = cursor.number + 1n
    const to = min(cursor.number + maxRange, limit)
    if (from > to) return null
    const end = await source.blockAt(to)
    const events = await source.events(from, to)
    return { from, to, end, events }
  }

  async function seenPass(seen: BlockRef, head: BlockRef) {
    const range = await readRange(seen, head.number, fast)
    if (!range) return null
    const inserted = await prisma.$transaction(async (tx) => {
      const { count } = await tx.chainEvent.createMany({
        data: range.events.map((o) => row(o, 'seen')),
        skipDuplicates: true,
      })
      await moveCursor(tx, 'seen', seen, range.end)
      await options.beforeCommit?.('seen')
      return count
    }, txOptions)
    return { from: range.from, to: range.to, inserted }
  }

  async function finalPass(final: BlockRef, finalized: BlockRef) {
    const range = await readRange(final, finalized.number, adapter)
    if (!range) return null
    if (range.to === finalized.number && range.end.hash !== finalized.hash) {
      throw new ChainUnavailableError(`${network}: nodes disagree on the finalized block`)
    }
    // Every block that holds an event must be the canonical one, or this read is not final.
    const hashes = new Map(range.events.map((o) => [o.block.number, o.block.hash]))
    for (const [number, hash] of hashes) {
      if ((await adapter.blockAt(number)).hash !== hash) {
        throw new ChainUnavailableError(`${network}: finalized logs do not match block ${number}`)
      }
    }

    // CLAUDE.md §4: every fact is confirmed by its transaction receipt before it becomes money.
    for (const o of range.events) await adapter.verify(o)

    // Seen earlier but absent from the final read. Either that fork is gone (the block hash at that
    // height changed) or a node left the log out; only the first may mark the row reverted.
    const missing = await prisma.chainEvent.findMany({
      where: {
        network,
        status: 'seen',
        blockNumber: { lte: range.to },
        NOT: range.events.map((o) => ({ eventId: o.eventId, blockHash: o.block.hash })),
      },
      select: { id: true, eventId: true, blockNumber: true, blockHash: true },
    })
    for (const row of missing) {
      if ((await adapter.blockAt(row.blockNumber)).hash === row.blockHash) {
        throw new ChainUnavailableError(`${network}: block ${row.blockNumber} is canonical but its log is missing`)
      }
    }

    const result = await prisma.$transaction(async (tx) => {
      const now = new Date()
      let finalized = 0
      for (const o of range.events) {
        const key = { network, eventId: o.eventId, blockHash: o.block.hash }
        // Every field is rewritten from the verified read: a `seen` row came from one unverified read
        // and may carry what a bad node said (an inflated amount under the right event id).
        const { network: _n, eventId: _e, blockHash: _b, ...verified } = row(o, 'final')
        const promoted = await tx.chainEvent.updateMany({
          where: { ...key, status: 'seen' },
          data: { ...verified, finalizedAt: now },
        })
        if (promoted.count === 0) {
          // Not seen before (the first read missed it, or it was mined and finalized between runs).
          const created = await tx.chainEvent.createMany({
            data: [{ ...row(o, 'final'), finalizedAt: now }],
            skipDuplicates: true,
          })
          if (created.count === 0) {
            const existing = await tx.chainEvent.findUnique({ where: { network_eventId_blockHash: key } })
            if (existing?.status !== 'final') throw new Error(`${network}: ${o.eventId} is ${existing?.status}`)
            continue // already final: an earlier run committed it
          }
        }
        finalized += 1
      }
      const orphans = missing
      if (orphans.length > 0) {
        const reverted = await tx.chainEvent.updateMany({
          where: { id: { in: orphans.map((r) => r.id) }, status: 'seen' },
          data: { status: 'reverted_by_reorg', revertedAt: now },
        })
        if (reverted.count !== orphans.length) throw new CursorMovedError(`${network}: rows changed under us`)
        await tx.chainIncident.create({
          data: {
            network,
            kind: 'reorg',
            details: json({ reverted: orphans.map((r) => ({ eventId: r.eventId, block: r.blockNumber })) }),
          },
        })
      }
      await moveCursor(tx, 'final', final, range.end)
      // The seen cursor never trails the final one.
      await tx.chainCursor.updateMany({
        where: { network, kind: 'seen', blockNumber: { lt: range.end.number } },
        data: { blockNumber: range.end.number, blockHash: range.end.hash },
      })
      // Treasury moves are rare and must be seen by a person: a proposal has a 48 h timelock for that.
      for (const o of range.events) {
        if (o.event.kind === 'treasury_proposed' || o.event.kind === 'treasury_changed') {
          await tx.chainIncident.create({ data: { network, kind: o.event.kind, details: json({ eventId: o.eventId, block: o.block.number }) } })
        }
      }
      await options.beforeCommit?.('final')
      return { finalized, reverted: orphans.length }
    }, txOptions)
    for (const o of range.events) {
      if (o.event.kind === 'treasury_proposed') log({ level: 'alert', event: 'treasury_proposed', block: o.block.number })
    }
    if (result.reverted > 0) log({ level: 'alert', event: 'reorg_reverted', count: result.reverted, upTo: range.to })
    return { from: range.from, to: range.to, ...result }
  }

  /**
   * One range of each pass. `{ final: false }` runs only the cheap `seen` pass on `seenAdapter`
   * (the worker does that every few seconds and the final pass about once a minute).
   */
  async function runOnce({ final: withFinal = true }: { final?: boolean } = {}): Promise<ConfirmationReport> {
    const halted = await prisma.chainHalt.findUnique({ where: { network } })
    if (halted) return { halted: halted.reason }

    const tip = await (withFinal ? adapter : fast).tip()
    if (tip.finalized.number > tip.latest.number) {
      throw new ChainUnavailableError(`${network}: finalized block is ahead of the head`)
    }
    let { seen, final } = await cursors()

    // The chain's own finality must never go backwards, and a block we treated as final must stay.
    // (The starting cursor is not a finality observation: right after a deploy it may be ahead.)
    // Only when every provider says so: one lagging replica must not stop a network.
    if (withFinal && final.number >= startBlock && tip.finalizedHighest < final.number) {
      return halt('finality_regressed', { cursor: final.number, finalized: tip.finalizedHighest })
    }
    if (withFinal && !(await isCanonical(final, tip.latest, adapter))) {
      return halt('final_reorg', { block: final.number, expected: final.hash })
    }

    let reorg = false
    if (seen.number < final.number || !(await isCanonical(seen, tip.latest, fast))) {
      // A fork replaced blocks we read. Everything above the final cursor is read again; rows from
      // the lost fork stay `seen` until the final pass marks them reverted.
      reorg = seen.number >= final.number
      if (reorg) {
        await prisma.chainIncident.create({ data: { network, kind: 'reorg', details: json({ at: seen.number, expected: seen.hash }) } })
        log({ level: 'warn', event: 'reorg_detected', at: seen.number })
      }
      await prisma.chainCursor.updateMany({
        where: { network, kind: 'seen', blockNumber: seen.number, blockHash: seen.hash },
        data: { blockNumber: final.number, blockHash: final.hash },
      })
      seen = final
    }

    let seenResult, finalResult
    try {
      seenResult = await seenPass(seen, tip.latest)
    } catch (error) {
      // One unverified provider must not be able to halt a network: skip the display pass and let
      // the final pass, read from every provider, decide.
      if (!(error instanceof UnknownTreasuryError)) throw error
      log({ level: 'warn', event: 'seen_unknown_treasury' })
      seenResult = null
    }
    try {
      // A provider lagging behind our final cursor: wait for it, do not finalize meanwhile.
      finalResult = !withFinal || tip.finalized.number < final.number ? null : await finalPass(final, tip.finalized)
    } catch (error) {
      if (error instanceof UnknownTreasuryError) return halt('unknown_treasury', { message: error.message })
      throw error
    }
    const finalAt = finalResult ? finalResult.to : final.number
    const seenAt = seenResult ? seenResult.to : seen.number
    const caughtUp = seenAt >= tip.latest.number && (!withFinal || finalAt >= tip.finalized.number)
    const lag = tip.latest.number - finalAt
    // Caught up yet far from the head: the network's finality (or our view of it) has stalled.
    if (withFinal && caughtUp && lag > (options.lagAlertBlocks ?? 5_000n)) log({ level: 'alert', event: 'finality_stalled', lag })
    return { halted: null, seen: seenResult, final: finalResult, reorg, caughtUp, lag }
  }

  /**
   * Runs until both cursors reach the tip seen by the latest run, `maxRuns` ranges were processed, or
   * `shouldStop` (checked between ranges, e.g. on SIGTERM) says so. Stopping between ranges is safe:
   * every range is committed or rolled back as a whole.
   */
  async function catchUp(maxRuns = 100, shouldStop: () => boolean = () => false) {
    const reports: ConfirmationReport[] = []
    for (let i = 0; i < maxRuns && !shouldStop(); i += 1) {
      const report = await runOnce()
      reports.push(report)
      if (report.halted !== null || report.caughtUp) break
    }
    return reports
  }

  return { network, runOnce, catchUp }
}

export { CursorMovedError }

function min(a: bigint, b: bigint) {
  return a < b ? a : b
}

/** Amounts go to the database only as bigint → decimal string: numeric(78,0) rounds fractions. */
function toDbUnits(value: bigint): string {
  if (typeof value !== 'bigint' || value < 0n) throw new RangeError('amount must be a non-negative bigint')
  return value.toString()
}

function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
}

function row(o: Observed, status: 'seen' | 'final'): Prisma.ChainEventCreateManyInput {
  const e: ChainEvent = o.event
  const [txHash] = o.eventId.split(':')
  return {
    network: o.network,
    eventId: o.eventId,
    blockHash: o.block.hash,
    blockNumber: o.block.number,
    txHash: txHash ?? o.tx,
    kind: e.kind,
    status,
    attribution: e.kind === 'treasury_inflow' ? 'unattributed' : null,
    mandateId: 'mandateId' in e ? toDbUnits(e.mandateId) : null,
    token: 'token' in e ? e.token : null,
    amount: e.kind === 'charged' || e.kind === 'treasury_inflow' || e.kind === 'treasury_outflow' || e.kind === 'payout_outflow' ? toDbUnits(e.amount) : null,
    payload: json(e),
  }
}
