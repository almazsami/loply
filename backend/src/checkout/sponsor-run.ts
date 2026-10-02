// The sponsor process (ADR 0005): pays the gas of checkout for payers. Run from backend/:
//   bun run sponsor
// Testnets only on stage 5a: the key comes from ~/.loply/testnet.env (SPONSOR_PRIVATE_KEY), is read
// here and nowhere else, and is never printed. It must be neither the keeper, nor a treasury, nor a
// payout address: a separate hot wallet with a small balance.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, defineChain, fallback, http, isHex, type Hex } from 'viem'

import { loplyMandatesKeeperAbi } from '../chains/evm/abi'
import { loadNetworks } from '../chains/networks'
import { createPrisma } from '../db'
import { localDatabaseUrl } from '../local-db'
import { createSponsor } from './sponsor'
import { createSponsorWriter } from './sponsor-writer'

function sponsorKey(): Hex {
  const file = process.env.LOPLY_TESTNET_ENV ?? join(homedir(), '.loply', 'testnet.env')
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('SPONSOR_PRIVATE_KEY='))
  const key = line?.slice('SPONSOR_PRIVATE_KEY='.length).trim()
  if (!key || !isHex(key) || key.length !== 66) throw new Error('SPONSOR_PRIVATE_KEY missing or malformed in ~/.loply/testnet.env')
  return key
}

const networks = loadNetworks(process.env).filter((n) => n.mandates)
if (networks.some((n) => !n.testnet)) throw new Error('the sponsor runs on testnets only on stage 5a (key custody for mainnet is not decided)')
const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
const key = sponsorKey()

const sponsors = []
for (const network of networks) {
  const writer = createSponsorWriter(network, key)
  const rpc = createPublicClient({
    chain: defineChain({ id: network.chainId, name: network.id, nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 }, rpcUrls: { default: { http: [...network.rpcUrls] } } }),
    transport: fallback(network.rpcUrls.map((u) => http(u))),
  })
  const keeper = await rpc.readContract({ address: network.mandates!, abi: loplyMandatesKeeperAbi, functionName: 'keeper' })
  const own = [keeper, ...network.treasuries, ...network.payouts].map((a) => a.toLowerCase())
  if (own.includes(writer.address.toLowerCase())) throw new Error(`${network.id}: the sponsor key must not be the keeper, a treasury or a payout address`)
  sponsors.push({ network, sponsor: createSponsor({ prisma, network, writer }) })
  console.log(JSON.stringify({ service: 'sponsor', network: network.id, event: 'started', address: writer.address }))
}

let stopping = false
process.on('SIGINT', () => (stopping = true))
process.on('SIGTERM', () => (stopping = true))
while (!stopping) {
  for (const { network, sponsor } of sponsors) {
    try {
      await sponsor.tick()
    } catch (error) {
      // Our error names only: a viem error can quote an RPC URL with an API key (CLAUDE.md §4).
      console.log(JSON.stringify({ service: 'sponsor', network: network.id, level: 'error', error: error instanceof Error ? error.name : 'unknown' }))
    }
  }
  await Bun.sleep(3_000)
}
await prisma.$disconnect()
