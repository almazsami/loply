import { createPublicClient, erc20Abi, http, type Address } from 'viem'

import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { accounts, assetOf } from './accounts'
import type { Ledger } from './ledger'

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
  ledger: Pick<Ledger, 'balance'>
  networks: EvmNetwork[]
  readBalance?: BalanceReader
  log?: (line: Record<string, unknown>) => void
}): Promise<ReconcileReport> {
  const { prisma, ledger, networks } = options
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
    // Cursor first, then the backlog: an event that becomes final in between is past this block.
    const cursor = await prisma.chainCursor.findUnique({ where: { network_kind: { network: n.id, kind: 'final' } } })
    if (!cursor) {
      check.status = 'not_settled'
      continue
    }
    check.block = cursor.blockNumber
    const backlog = await prisma.chainEvent.count({
      where: { network: n.id, status: 'final', kind: { in: ['charged', 'treasury_inflow', 'treasury_outflow'] }, blockNumber: { lte: cursor.blockNumber }, ledger: { is: null } },
    })
    if (backlog > 0) {
      check.status = 'not_settled'
      continue
    }

    try {
      for (const token of Object.values(n.tokens)) {
        if (!token) continue
        const asset = assetOf(n, token.address)
        const sum = async (holders: readonly Address[]) => {
          let total = 0n
          for (const h of holders) total += await readBalance(n, token.address, h, cursor.blockNumber)
          return total
        }
        const [owed] = await prisma.$queryRaw<{ total: Prisma.Decimal | null }[]>`
          SELECT SUM(CASE WHEN e.side = a.normal_side THEN e.amount ELSE -e.amount END) AS total
          FROM ledger_entry e JOIN ledger_account a ON a.id = e.account_id
          WHERE a.asset = ${asset} AND a.merchant_id IS NOT NULL
            AND (a.code LIKE '%:available' OR a.code LIKE '%:payout_reserved')`
        const a: AssetCheck = {
          asset,
          ledger: {
            incoming: await ledger.balance(accounts.incoming(asset).code),
            quarantine: await ledger.balance(accounts.quarantine(asset).code),
            payout: await ledger.balance(accounts.payout(asset).code),
            owedToMerchants: BigInt((owed?.total ?? new Prisma.Decimal(0)).toFixed(0)),
          },
          chain: { treasury: await sum(n.treasuries), payout: await sum(n.payouts) },
          problems: [],
        }
        if (a.ledger.incoming + a.ledger.quarantine !== a.chain.treasury) a.problems.push('treasury_differs')
        if (a.ledger.payout !== a.chain.payout) a.problems.push('payout_differs')
        if (a.ledger.owedToMerchants > a.ledger.incoming + a.ledger.payout) a.problems.push('owed_exceeds_holdings')
        check.assets.push(a)
      }
    } catch (error) {
      if (!(error instanceof ChainBalanceUnavailable)) throw error
      check.status = 'chain_unavailable'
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
          details: JSON.parse(JSON.stringify({ block: cursor.blockNumber, assets: bad }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))),
        },
      })
      log({ level: 'alert', event: 'mismatch', network: n.id, assets: bad.map((b) => ({ asset: b.asset, problems: b.problems })) })
    }
  }
  return report
}
