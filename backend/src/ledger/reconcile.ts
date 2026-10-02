import { createPublicClient, erc20Abi, http, type Address } from 'viem'

import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { accounts, assetOf } from './accounts'

/**
 * Daily reconciliation, ledger-and-aml-spec §8. Per asset:
 * 1. debits equal credits;
 * 2. incoming + quarantine equals what the treasuries hold on chain;
 * 3. payout equals what the payout addresses hold on chain;
 * 4. what merchants may withdraw (available + payout_reserved) is at most incoming + payout.
 * Chain balances are read at the final block the ledger has reached, from every provider, and must
 * agree - a charge that is not final yet must not show up as a difference. A mismatch is written as
 * a `reconciliation` incident; payouts (stage 8) do not run while one is open.
 */

export type BalanceReader = (network: EvmNetwork, token: Address, holder: Address, block: bigint) => Promise<bigint>

export type AssetCheck = {
  asset: string
  ledger: { incoming: bigint; quarantine: bigint; payout: bigint; owedToMerchants: bigint }
  chain: { treasury: bigint; payout: bigint }
  problems: string[]
}

export type NetworkCheck = {
  network: string
  /** ok, mismatch, or a reason it could not be checked now (retry later, not a difference). */
  status: 'ok' | 'mismatch' | 'halted' | 'not_settled' | 'chain_unavailable'
  block?: bigint
  assets: AssetCheck[]
}

/** `ok` only when every network was checked and matched; a network that could not be checked is not ok. */
export type ReconcileReport = { ok: boolean; unbalancedAssets: string[]; networks: NetworkCheck[] }

/** Every configured provider must answer the same balance; one disagreeing or failing stops the check. */
export const readBalanceFromAllProviders: BalanceReader = async (network, token, holder, block) => {
  const answers = await Promise.allSettled(
    network.rpcUrls.map((url) =>
      createPublicClient({ transport: http(url, { retryCount: 1, timeout: 15_000 }) }).readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [holder],
        blockNumber: block,
      }),
    ),
  )
  const values = answers.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : []))
  if (values.length < network.confirmQuorum) throw new ChainBalanceUnavailable(`${network.id}: too few providers answered`)
  if (values.some((v) => v !== values[0])) throw new ChainBalanceUnavailable(`${network.id}: providers disagree on a balance`)
  return values[0]!
}

export class ChainBalanceUnavailable extends Error {
  override name = 'ChainBalanceUnavailable'
}

export async function reconcile(options: {
  prisma: DbClient
  networks: EvmNetwork[]
  readBalance?: BalanceReader
  log?: (line: Record<string, unknown>) => void
}): Promise<ReconcileReport> {
  const { prisma, networks } = options
  const readBalance = options.readBalance ?? readBalanceFromAllProviders
  // Logs carry asset names and outcomes; the amounts go to the incident for a person, not to logs.
  const log = options.log ?? ((line) => console.log(JSON.stringify({ service: 'reconcile', ...line })))

  const unbalanced = await prisma.$queryRaw<{ asset: string }[]>`
    SELECT a.asset FROM ledger_entry e JOIN ledger_account a ON a.id = e.account_id
    GROUP BY a.asset HAVING SUM(CASE WHEN e.side = 'D' THEN e.amount ELSE -e.amount END) <> 0`
  const report: ReconcileReport = { ok: unbalanced.length === 0, unbalancedAssets: unbalanced.map((r) => r.asset), networks: [] }
  if (unbalanced.length > 0) {
    await prisma.ledgerIncident.create({ data: { network: 'all', kind: 'reconciliation', details: { unbalancedAssets: report.unbalancedAssets } } })
    log({ level: 'alert', event: 'unbalanced', assets: report.unbalancedAssets })
  }

  for (const n of networks) {
    const check: NetworkCheck = { network: n.id, status: 'ok', assets: [] }
    report.networks.push(check)
    if (await prisma.chainHalt.findUnique({ where: { network: n.id } })) {
      check.status = 'halted'
      report.ok = false
      continue
    }
    // One snapshot of the database for the cursor, the backlog and every ledger figure; ledger
    // figures count only chain events up to the cursor block, the block the chain is read at.
    const snapshot = await prisma.$transaction(
      async (tx) => {
        const cursor = await tx.chainCursor.findUnique({ where: { network_kind: { network: n.id, kind: 'final' } } })
        if (!cursor) return null
        const backlog = await tx.chainEvent.count({
          where: { network: n.id, status: 'final', kind: { in: ['charged', 'treasury_inflow', 'treasury_outflow'] }, blockNumber: { lte: cursor.blockNumber }, ledger: { is: null } },
        })
        const at = cursor.blockNumber
        // bounded: only chain events up to the cursor block, for comparing with the chain at that block.
        const sum = async (where: Prisma.Sql, bounded = true) => {
          const [row] = await tx.$queryRaw<{ total: Prisma.Decimal | null }[]>`
            SELECT SUM(CASE WHEN e.side = a.normal_side THEN e.amount ELSE -e.amount END) AS total
            FROM ledger_entry e
            JOIN ledger_account a ON a.id = e.account_id
            JOIN ledger_transaction t ON t.id = e.transaction_id
            LEFT JOIN chain_event c ON c.id = t.chain_event_id
            WHERE ${where} AND (${!bounded} OR c.id IS NULL OR c.block_number <= ${at})`
          return BigInt((row?.total ?? new Prisma.Decimal(0)).toFixed(0))
        }
        const assets = []
        for (const token of Object.values(n.tokens)) {
          if (!token) continue
          const asset = assetOf(n, token.address)
          assets.push({
            token: token.address,
            asset,
            incoming: await sum(Prisma.sql`a.code = ${accounts.incoming(asset).code}`),
            quarantine: await sum(Prisma.sql`a.code = ${accounts.quarantine(asset).code}`),
            payout: await sum(Prisma.sql`a.code = ${accounts.payout(asset).code}`),
            // A ledger-only rule (spec §8.4), so on the whole ledger in this snapshot: an AML decision
            // on a later charge is not a chain event and cannot be cut at the block.
            owedToMerchants: await sum(
              Prisma.sql`a.asset = ${asset} AND a.merchant_id IS NOT NULL AND (a.code LIKE '%:available' OR a.code LIKE '%:payout_reserved')`,
              false,
            ),
            holdings:
              (await sum(Prisma.sql`a.code = ${accounts.incoming(asset).code}`, false)) +
              (await sum(Prisma.sql`a.code = ${accounts.payout(asset).code}`, false)),
          })
        }
        return { block: at, backlog, assets }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000 },
    )
    if (!snapshot || snapshot.backlog > 0) {
      check.status = 'not_settled'
      report.ok = false
      continue
    }
    check.block = snapshot.block

    try {
      for (const s of snapshot.assets) {
        const sum = async (holders: readonly Address[]) => {
          let total = 0n
          for (const h of holders) total += await readBalance(n, s.token, h, snapshot.block)
          return total
        }
        const a: AssetCheck = {
          asset: s.asset,
          ledger: { incoming: s.incoming, quarantine: s.quarantine, payout: s.payout, owedToMerchants: s.owedToMerchants },
          chain: { treasury: await sum(n.treasuries), payout: await sum(n.payouts) },
          problems: [],
        }
        if (a.ledger.incoming + a.ledger.quarantine !== a.chain.treasury) a.problems.push('treasury_differs')
        if (a.ledger.payout !== a.chain.payout) a.problems.push('payout_differs')
        if (s.owedToMerchants > s.holdings) a.problems.push('owed_exceeds_holdings')
        check.assets.push(a)
      }
    } catch (error) {
      if (!(error instanceof ChainBalanceUnavailable)) throw error
      check.status = 'chain_unavailable'
      // Not a difference, but not a check either: the run is not reported as fine.
      report.ok = false
      continue
    }

    const bad = check.assets.filter((a) => a.problems.length > 0)
    if (bad.length > 0) {
      check.status = 'mismatch'
      report.ok = false
      await prisma.ledgerIncident.create({
        data: {
          network: n.id,
          kind: 'reconciliation',
          details: JSON.parse(JSON.stringify({ block: snapshot.block, assets: bad }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))),
        },
      })
      log({ level: 'alert', event: 'mismatch', network: n.id, assets: bad.map((b) => ({ asset: b.asset, problems: b.problems })) })
    }
  }
  return report
}
