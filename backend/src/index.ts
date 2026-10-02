// Adapted from di-sukharev/vibe.
import { createApp, isLoopbackHost } from './app'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { createCheckoutChain } from './checkout/chain'
import { euEeaCountries } from './checkout/routes'
import { createBackendRuntime } from './runtime'
import { shutdownBackend } from './shutdown'

const runtime = createBackendRuntime()
const networks = [...runtime.chains.values()].map((c) => c.network)
const checkoutDist = runtime.env.LOPLY_CHECKOUT_DIST ?? resolve(import.meta.dir, '../../checkout/dist')
const app = createApp({
  prisma: runtime.prisma,
  chains: runtime.chains,
  // An explicit switch, not derived from the bind address alone (security review stage 3, #9).
  exposeInternal: runtime.env.LOPLY_INTERNAL_ROUTES === 'on' && isLoopbackHost(runtime.env.HOST),
  checkout: {
    prisma: runtime.prisma,
    networks,
    chains: new Map(networks.filter((n) => n.mandates).map((n) => [n.id, createCheckoutChain(n)])),
    checkoutBaseUrl: runtime.env.LOPLY_CHECKOUT_URL,
    geo: runtime.env.LOPLY_GEO_HEADER ? { header: runtime.env.LOPLY_GEO_HEADER, blocked: euEeaCountries } : undefined,
  },
  checkoutPage: existsSync(resolve(checkoutDist, 'index.html')) ? { dir: checkoutDist } : undefined,
  merchantApi: runtime.secrets ? { prisma: runtime.prisma, secrets: runtime.secrets, networks: [...runtime.chains.values()].map((c) => c.network), chains: runtime.chains, checkoutBaseUrl: runtime.env.LOPLY_CHECKOUT_URL, testnet: runtime.chains.size > 0 && [...runtime.chains.values()].every((c) => c.network.testnet) } : undefined,
})

const server = Bun.serve({
  hostname: runtime.env.HOST,
  port: runtime.env.PORT,
  fetch: app.fetch,
})

console.log(`Backend listening on ${server.url}`)
console.log(`Networks: ${[...runtime.chains.keys()].join(', ')}`)
if (!runtime.secrets) console.log('Merchant API off: no LOPLY_SECRETS_KEY (run `bun run merchant init`)')

let shuttingDown = false

async function shutdown(signal: string) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`Backend received ${signal}; shutting down`)
  await shutdownBackend(server, runtime, runtime.env.SHUTDOWN_GRACE_SECONDS * 1000)
  // Explicit: under `bun --watch` the file watcher would otherwise keep the process alive.
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
