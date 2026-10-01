// Ledger operator commands. Run from the repository root:
//   bun run ledger balances <network>              ledger balances of a network, by account
//   bun run ledger plan-sweep <network> <TOKEN>    plan the treasury → payout sweep; prints the amount
//   bun run ledger cancel-sweep <sweepId> <reason> withdraw a plan that will not be sent
//   bun run ledger reconcile                       ledger against chain balances (spec §8)
// Testnet only, until the API (stage 5) and AML (stage 6) exist:
//   bun run ledger intent <network> <mandateId> <price>   charge intent for a test charge
//   bun run ledger aml-pass <ledgerTxId>                  clear a charge as if AML had passed it
import { randomBytes } from 'node:crypto'

import { loadNetworks } from '../chains/networks'
import { providerEnv } from '../chains/provider-env'
import { createPrisma } from '../db'
import { localDatabaseUrl } from '../local-db'
import { createLedger } from './ledger'

const networks = loadNetworks(providerEnv())
const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
const ledger = createLedger({ prisma, networks })
const [command, ...args] = process.argv.slice(2)
const plain = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)

function testnetOnly() {
  if (networks.some((n) => !n.testnet)) throw new Error(`${command} is for testnets only`)
}

function network(id: string | undefined) {
  const n = networks.find((x) => x.id === id)
  if (!n) throw new Error(`unknown or disabled network ${id}; enabled: ${networks.map((x) => x.id).join(', ')}`)
  return n
}

async function main() {
  switch (command) {
    case 'balances': {
      const n = network(args[0])
      const rows = await prisma.ledgerAccount.findMany({ where: { asset: { startsWith: `${n.id}:` } }, orderBy: { code: 'asc' } })
      for (const r of rows) console.log(`${r.code.padEnd(80)} ${await ledger.balance(r.code)}`)
      return
    }
    case 'plan-sweep': {
      const plan = await ledger.planSweep(network(args[0]).id, args[1] ?? 'USDT')
      console.log(plan ? plain({ sweepId: plan.id, amount: plan.amount.toFixed(0), to: plan.toAddress }) : 'nothing to sweep')
      return
    }
    case 'cancel-sweep': {
      await ledger.cancelSweep(BigInt(args[0]!), args.slice(1).join(' ') || 'cancelled by operator')
      console.log('cancelled')
      return
    }
    case 'intent': {
      testnetOnly()
      const n = network(args[0])
      const token = n.tokens.USDT!
      const price = BigInt(args[2]!)
      // ADR 0004 with the customer paying fees: 0.5% (rounded down here) plus a fixed $0.10.
      const commission = (price * 5n) / 1000n
      const transactionFee = 10n ** BigInt(token.decimals) / 10n
      const merchant =
        (await prisma.merchant.findFirst({ where: { name: 'testnet merchant' } })) ?? (await prisma.merchant.create({ data: { name: 'testnet merchant' } }))
      const chargeRef = `0x${randomBytes(32).toString('hex')}`
      const amount = price + commission + transactionFee
      await ledger.createChargeIntent({
        network: n.id,
        chargeRef,
        mandateId: BigInt(args[1]!),
        merchantId: merchant.id,
        token: token.address,
        amount,
        merchantCredit: price,
        commission,
        transactionFee,
        feeBearer: 'customer',
      })
      console.log(plain({ merchantId: merchant.id, chargeRef, amount }))
      return
    }
    case 'aml-pass': {
      testnetOnly()
      console.log(await ledger.amlDecision(BigInt(args[0]!), 'pass', { provider: 'manual-testnet' }))
      return
    }
    case 'reconcile': {
      const { reconcile } = await import('./reconcile')
      const report = await reconcile({ prisma, ledger, networks })
      console.log(plain(report))
      if (!report.ok) process.exitCode = 1
      return
    }
    default:
      console.error('usage: bun run ledger <balances|plan-sweep|cancel-sweep|reconcile|intent|aml-pass> ...')
      process.exitCode = 2
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : 'unknown error')
  process.exitCode = 1
} finally {
  await prisma.$disconnect()
}
