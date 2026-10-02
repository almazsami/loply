// The worker: everything except signing. `bun run worker` loops; `--once` does one full pass.
//   - confirmation service: display pass every 5 s, final pass every 60 s (as `bun run confirmations`);
//   - after each final pass: ledger postings, mandate activations and cancellations, charges booked
//     → AML → completed/blocked, `mandate.expiring` warnings;
//   - expired sign_url links; webhook deliveries every pass.
// AML on stage 5 is the testnet stub: every payer passes except those in LOPLY_AML_STUB_BLOCK
// (comma-separated addresses). On mainnet charges wait in aml_pending until stage 6.
// Nothing here prints a URL, an address or an amount.
import { createSecrets, loadSecretsKey } from '../api/secrets'
import { createMandateProcessor } from '../billing/mandates'
import { createSettlement, stubAml } from '../billing/settlement'
import { ChainMismatchError, ChainUnavailableError } from '../chains/adapter'
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { loadNetworks } from '../chains/networks'
import { providerEnv } from '../chains/provider-env'
import { createConfirmationService, CursorMovedError } from '../confirmations/service'
import { createPrisma } from '../db'
import { createLedger } from '../ledger/ledger'
import { localDatabaseUrl } from '../local-db'
import { createWebhookDispatcher } from '../webhooks/delivery'

const once = process.argv.includes('--once')
const seenEveryMs = 5_000
const finalEveryMs = 60_000

let stopping = false
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => (stopping = true))

const env = providerEnv()
const networks = loadNetworks(env)
const testnet = networks.length > 0 && networks.every((n) => n.testnet)
const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
const checkoutBaseUrl = process.env.LOPLY_CHECKOUT_URL ?? 'https://pay.loply.io/m/'
const adapters = new Map(networks.map((n) => [n.id, { adapter: createEvmAdapter(n), network: n }]))
const services = networks.map((network) => {
  if (network.startBlock === null) throw new Error(`${network.id}: no mandates contract deployed`)
  return createConfirmationService({
    prisma,
    adapter: adapters.get(network.id)!.adapter,
    seenAdapter: createEvmAdapter({ ...network, rpcUrls: network.rpcUrls.slice(0, 1), confirmQuorum: 1 }),
    startBlock: network.startBlock,
  })
})
const ledger = createLedger({ prisma, networks })
const processor = createMandateProcessor({ prisma, networks, checkoutBaseUrl })
const aml = testnet ? stubAml((process.env.LOPLY_AML_STUB_BLOCK ?? '').split(',').filter(Boolean), true) : null
const settlement = createSettlement({ prisma, networks, ledger, aml, chains: adapters })
const secretsKey = loadSecretsKey(process.env)
const webhooks = secretsKey ? createWebhookDispatcher({ prisma, secrets: createSecrets(secretsKey), allowPrivate: testnet }) : null
if (!webhooks) console.log(JSON.stringify({ service: 'worker', event: 'webhooks_off', reason: 'no LOPLY_SECRETS_KEY' }))

const plain = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))
const errorText = (error: unknown) => {
  const ours = error instanceof ChainUnavailableError || error instanceof ChainMismatchError || error instanceof CursorMovedError
  return ours ? (error as Error).message : error instanceof Error ? error.name : 'unknown error'
}

async function pass(withFinal: boolean) {
  for (const service of services) {
    try {
      const reports = withFinal ? await service.catchUp(once ? 100_000 : 100, () => stopping) : [await service.runOnce({ final: false })]
      const last = reports.at(-1)
      if (once || reports.some((r) => r.halted !== null || r.seen?.inserted || r.final?.finalized || r.final?.reverted)) {
        console.log(plain({ network: service.network, runs: reports.length, last }))
      }
      if (withFinal) {
        const posted = await ledger.postFinalEvents(service.network)
        const mandates = await processor.processNetwork(service.network)
        const settled = await settlement.run(service.network)
        if (once || posted.posted || posted.suspense || Object.keys(mandates).length || settled.linked || settled.completed || settled.blocked) {
          console.log(plain({ network: service.network, ledger: posted, mandates, settled }))
        }
      }
    } catch (error) {
      console.error(plain({ network: service.network, error: errorText(error) }))
    }
  }
  try {
    await processor.expireLinks()
    if (webhooks) {
      const delivered = await webhooks.deliverDue(50)
      if (once || delivered.delivered || delivered.retry || delivered.failed || delivered.error) console.log(plain({ webhooks: delivered }))
    }
  } catch (error) {
    console.error(plain({ worker: 'webhooks', error: errorText(error) }))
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
