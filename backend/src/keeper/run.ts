// The keeper process (ADR 0001 §4: the only holder of the keeper key). Run from backend/:
//   bun run keeper                                     loop over the enabled networks
//   bun run keeper --once                              one pass, then exit
//   bun run keeper clear-halt <network> "<who: why>"   a person reviewed the unexplained charges
//
// Testnets only on stage 5: the key comes from ~/.loply/testnet.env (KEEPER_PRIVATE_KEY), is read
// here and nowhere else, and is never printed. Mainnet needs key custody decided first.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, fallback, http, isHex, type Hex } from 'viem'

import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { loadNetworks } from '../chains/networks'
import { providerEnv } from '../chains/provider-env'
import { createPrisma } from '../db'
import { createLedger } from '../ledger/ledger'
import { localDatabaseUrl } from '../local-db'
import { createChainWriter } from './chain-writer'
import { createKeeper, takeKeeperLock } from './keeper'

const args = process.argv.slice(2)
const once = args.includes('--once')
const databaseUrl = process.env.DATABASE_URL ?? localDatabaseUrl
const networks = loadNetworks(providerEnv())
const prisma = createPrisma(databaseUrl)

function keeperKey(): Hex {
  const file = join(homedir(), '.loply', 'testnet.env')
  if (!existsSync(file)) throw new Error('~/.loply/testnet.env not found')
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('KEEPER_PRIVATE_KEY='))
  const key = line?.slice('KEEPER_PRIVATE_KEY='.length).trim()
  if (!key || !isHex(key) || key.length !== 66) throw new Error('KEEPER_PRIVATE_KEY missing or malformed in ~/.loply/testnet.env')
  return key
}

async function clearHalt(networkId: string | undefined, reason: string) {
  if (!networkId || !reason) throw new Error('usage: bun run keeper clear-halt <network> "<who: why>"')
  const [last] = await prisma.ledgerIncident.findMany({ where: { network: networkId, kind: 'charge_unmatched' }, orderBy: { id: 'desc' }, take: 1 })
  if (!last) return console.log(`${networkId}: no unexplained charges, nothing to clear`)
  await prisma.keeperHaltClear.create({ data: { network: networkId, clearedUpTo: last.id, clearedBy: reason.split(':')[0]!.trim() || 'operator', reason } })
  console.log(`${networkId}: keeper may send again (cleared up to incident ${last.id})`)
}

const keeperAbi = [{ type: 'function', name: 'keeper', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const

async function main() {
  if (args[0] === 'clear-halt') return clearHalt(args[1], args.slice(2).join(' '))
  if (networks.some((n) => !n.testnet)) throw new Error('the keeper runs on testnets only on stage 5 (key custody for mainnet is not decided)')
  const key = keeperKey()
  const keepers = []
  const locks = []
  for (const network of networks) {
    const lock = await takeKeeperLock(databaseUrl, network.id)
    if (!lock) throw new Error(`${network.id}: another keeper is running`)
    locks.push(lock)
    const writer = createChainWriter(network, key)
    // The key must be the contract's keeper, or every charge would revert and burn gas.
    const rpc = createPublicClient({ transport: fallback(network.rpcUrls.map((u) => http(u))) })
    const onChain = await rpc.readContract({ address: network.mandates!, abi: keeperAbi, functionName: 'keeper' })
    if (onChain.toLowerCase() !== writer.address.toLowerCase()) throw new Error(`${network.id}: KEEPER_PRIVATE_KEY is not the contract's keeper`)
    const ledger = createLedger({ prisma, networks })
    keepers.push(createKeeper({ prisma, network, adapter: createEvmAdapter(network), writer, ledger, checkoutBaseUrl: process.env.LOPLY_CHECKOUT_URL ?? 'https://pay.loply.io/m/' }))
    console.log(JSON.stringify({ service: 'keeper', network: network.id, event: 'started' }))
  }

  let stopping = false
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => (stopping = true))
  do {
    for (const [i, keeper] of keepers.entries()) {
      try {
        // A pass: settle what is in flight, then send while there is something due.
        for (let step = 0; step < 20 && !stopping; step++) {
          const r = await keeper.tick()
          if (once || 'halted' in r || ('attempted' in r && r.attempted !== null)) console.log(JSON.stringify({ service: 'keeper', network: networks[i]!.id, ...r }))
          if ('halted' in r || ('attempted' in r && r.attempted === null)) break
          if ('inFlight' in r) await Bun.sleep(1_000)
        }
      } catch (error) {
        // Our error names only: a viem error can quote an RPC URL with an API key (CLAUDE.md §4).
        console.error(JSON.stringify({ service: 'keeper', network: networks[i]!.id, error: error instanceof Error ? error.name : 'unknown' }))
      }
    }
    for (let waited = 0; !once && !stopping && waited < 5_000; waited += 250) await Bun.sleep(250)
  } while (!once && !stopping)
  for (const lock of locks) await lock.release()
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'failed')
    process.exitCode = 1
  })
  .finally(() => prisma.$disconnect())
