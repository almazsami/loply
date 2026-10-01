// Confirmation worker. `bun run confirmations` loops over the configured networks: the display-only
// `seen` pass every 5 s on one provider, the final pass (money) every 60 s on every provider.
// `bun run confirmations --once` catches up once, final pass included, and prints what it did.
// After every final pass the ledger posts the new final events (ledger-and-aml-spec §3.1).
//
// Provider URLs with API keys live outside the repo in ~/.loply/rpc.env (RPC_URLS_<NETWORK>=a,b);
// variables already set in the environment win. Nothing here prints a URL.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { ChainMismatchError, ChainUnavailableError } from '../chains/adapter'
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { loadNetworks } from '../chains/networks'
import { createPrisma } from '../db'
import { createLedger } from '../ledger/ledger'
import { localDatabaseUrl } from '../local-db'
import { createConfirmationService, CursorMovedError } from './service'

const once = process.argv.includes('--once')
const seenEveryMs = 5_000
// About 260k calls a month per network on the second provider at this pace: two mainnet networks
// fit Ankr's free 200M credits (~1M calls) a month (checked 2026-09-29, confirmation spec §8).
const finalEveryMs = 60_000

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => (stopping = true))

function providerEnv(): Record<string, string | undefined> {
  const file = join(homedir(), '.loply', 'rpc.env')
  const fromFile: Record<string, string> = {}
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^(RPC_URLS_[A-Z_]+)=(.*)$/)
      if (match) fromFile[match[1]!] = match[2]!.trim()
    }
  }
  return { ...fromFile, ...process.env }
}

const networks = loadNetworks(providerEnv())
const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
const services = networks.map((network) => {
  if (network.startBlock === null) throw new Error(`${network.id}: no mandates contract deployed`)
  return createConfirmationService({
    prisma,
    adapter: createEvmAdapter(network),
    // The first configured provider (publicnode by default) serves the frequent display pass.
    seenAdapter: createEvmAdapter({ ...network, rpcUrls: network.rpcUrls.slice(0, 1), confirmQuorum: 1 }),
    startBlock: network.startBlock,
  })
})

const ledger = createLedger({ prisma, networks })

const plain = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))

async function pass(withFinal: boolean) {
  for (const service of services) {
    try {
      // --once means "until caught up": a fresh database may be ~100k blocks behind on BSC.
      const reports = withFinal
        ? await service.catchUp(once ? 100_000 : 100, () => stopping)
        : [await service.runOnce({ final: false })]
      const last = reports.at(-1)
      if (once || reports.some((r) => r.halted !== null || r.seen?.inserted || r.final?.finalized || r.final?.reverted)) {
        console.log(plain({ network: service.network, runs: reports.length, last }))
      }
      if (withFinal) {
        const posted = await ledger.postFinalEvents(service.network)
        if (once || posted.posted || posted.suspense) console.log(plain({ ledger: posted }))
      }
    } catch (error) {
      // One network failing never stops the others; its cursor has not moved.
      // Our own error texts only: a database or viem error may quote an address, an amount or an RPC
      // URL with an API key in it (CLAUDE.md §4). Those are reduced to their class name.
      const ours = error instanceof ChainUnavailableError || error instanceof ChainMismatchError || error instanceof CursorMovedError
      const text = ours ? (error as Error).message : error instanceof Error ? error.name : 'unknown error'
      console.error(plain({ network: service.network, error: text }))
    }
  }
}

let lastFinal = 0
do {
  const withFinal = once || Date.now() - lastFinal >= finalEveryMs
  await pass(withFinal)
  if (withFinal) lastFinal = Date.now()
  for (let waited = 0; !once && !stopping && waited < seenEveryMs; waited += 250) await Bun.sleep(250)
} while (!once && !stopping)
await prisma.$disconnect()
