// Confirmation worker. `bun run confirmations` loops over the configured networks every few seconds;
// `bun run confirmations --once` catches up once and prints what it did (used for testnet checks).
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { loadNetworks } from '../chains/networks'
import { createPrisma } from '../db'
import { localDatabaseUrl } from '../local-db'
import { createConfirmationService } from './service'

const once = process.argv.includes('--once')
let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => (stopping = true))
const intervalMs = 5_000

const networks = loadNetworks(process.env)
const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
const services = networks.map((network) => {
  if (network.startBlock === null) throw new Error(`${network.id}: no mandates contract deployed`)
  return createConfirmationService({ prisma, adapter: createEvmAdapter(network), startBlock: network.startBlock })
})

const plain = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))

async function pass() {
  for (const service of services) {
    try {
      // --once means "until caught up": a fresh database may be ~100k blocks behind on BSC.
      const reports = await service.catchUp(once ? 100_000 : 100, () => stopping)
      const last = reports.at(-1)
      if (once || reports.some((r) => r.halted !== null || r.seen?.inserted || r.final?.finalized || r.final?.reverted)) {
        console.log(plain({ network: service.network, runs: reports.length, last }))
      }
    } catch (error) {
      // One network failing never stops the others; its cursor has not moved.
      console.error(plain({ network: service.network, error: error instanceof Error ? error.message : String(error) }))
    }
  }
}

do {
  await pass()
  for (let waited = 0; !once && !stopping && waited < intervalMs; waited += 250) await Bun.sleep(250)
} while (!once && !stopping)
await prisma.$disconnect()
