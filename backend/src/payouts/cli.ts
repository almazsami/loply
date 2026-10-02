// Payouts by an operator (owner's decision 2026-10-02: nothing leaves without a person's command).
// Run from backend/:
//   bun run payouts list                   requested and in-flight payouts
//   bun run payouts send <payoutId>        sign with the payout key, send, wait for the receipt
//   bun run payouts cancel <payoutId>      withdraw a request that was not sent; money back to available
// Testnets only on stage 5: the key is PAYOUT_PRIVATE_KEY in ~/.loply/testnet.env, never printed.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isHex, type Hex } from 'viem'

import { formatUnits } from '../billing/pricing'
import { loadNetworks } from '../chains/networks'
import { providerEnv } from '../chains/provider-env'
import { createPrisma } from '../db'
import { localDatabaseUrl } from '../local-db'
import { createPayoutSender } from './sender'

const [command, id] = process.argv.slice(2)
const networks = loadNetworks(providerEnv())
const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)

function payoutKey(): Hex {
  const file = join(homedir(), '.loply', 'testnet.env')
  if (!existsSync(file)) throw new Error('~/.loply/testnet.env not found')
  const key = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('PAYOUT_PRIVATE_KEY='))?.slice('PAYOUT_PRIVATE_KEY='.length).trim()
  if (!key || !isHex(key) || key.length !== 66) throw new Error('PAYOUT_PRIVATE_KEY missing or malformed in ~/.loply/testnet.env')
  return key
}

async function main() {
  if (command === 'list') {
    const rows = await prisma.payout.findMany({ where: { status: { in: ['requested', 'signed', 'sent'] } }, orderBy: { createdAt: 'asc' } })
    for (const p of rows) {
      const d = Object.values(networks.find((n) => n.id === p.network)?.tokens ?? {}).find((t) => t?.address.toLowerCase() === p.tokenAddress)?.decimals ?? 0
      console.log(`${p.id}  ${p.network}  ${p.token} ${formatUnits(BigInt(p.amount.toFixed(0)), d)}  ${p.status}  merchant ${p.merchantId}`)
    }
    if (rows.length === 0) console.log('no open payouts')
    return
  }
  if ((command !== 'send' && command !== 'cancel') || !id) throw new Error('usage: bun run payouts <list|send|cancel> [payoutId]')
  if (networks.some((n) => !n.testnet)) throw new Error('payouts are sent from here on testnets only (stage 8 brings the mainnet process)')
  const p = await prisma.payout.findUnique({ where: { id } })
  const network = networks.find((n) => n.id === p?.network)
  if (!p || !network) throw new Error(`no payout ${id} on an enabled network`)
  const sender = createPayoutSender({ prisma, network, privateKey: payoutKey() })
  const after = command === 'send' ? await sender.send(id) : await sender.cancel(id)
  console.log(`${after.id}: ${after.status}${after.txHash ? ` tx ${after.txHash}` : ''}${after.status === 'sent' ? ' (the worker books it once final)' : ''}`)
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
