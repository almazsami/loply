// Local look at the checkout page on a throwaway database: never the sandbox's. Usage (from backend/):
//   DATABASE_URL=<throwaway> bun scripts/preview-checkout.ts [port]
// Creates a demo merchant, a plan and two links (open network, fixed BSC), serves API + page.
import { randomBytes, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { createApp } from '../src/app'
import { createSecrets } from '../src/api/secrets'
import { signedRequest } from '../src/api/test-client'
import { createCheckoutChain } from '../src/checkout/chain'
import { loadNetworks } from '../src/chains/networks'
import { createPrisma } from '../src/db'
import { localDatabaseUrl } from '../src/local-db'
import { createMerchant } from '../src/merchants/merchants'

const url = process.env.DATABASE_URL ?? ''
if (!url || url === localDatabaseUrl || url.includes(':54329/')) throw new Error('preview needs a throwaway DATABASE_URL, never the sandbox database')
const port = Number(process.argv[2] ?? 3100)
const prisma = createPrisma(url)
const secrets = createSecrets(randomBytes(32).toString('base64'))
const networks = loadNetworks({})
const base = `http://127.0.0.1:${port}/m/`
const app = createApp({
  prisma,
  merchantApi: { prisma, secrets, networks, checkoutBaseUrl: base, testnet: true },
  checkout: { prisma, networks, chains: new Map(networks.filter((n) => n.mandates).map((n) => [n.id, createCheckoutChain(n)])), checkoutBaseUrl: base },
  checkoutPage: { dir: resolve(import.meta.dir, '../../checkout/dist') },
})
const m = await createMerchant(prisma, secrets, { name: 'Demo VPN' })
const call = async (method: string, path: string, body?: unknown) =>
  (await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, method, path, body, idempotencyKey: method === 'POST' ? randomUUID() : undefined })).json()
const plan = await call('POST', '/v1/plans', { name: 'VPN Pro', amount: '4.00', period: 'monthly' })
const open = await call('POST', '/v1/mandates', { plan_id: plan.plan_id, customer_ref: 'tg_demo' })
const bsc = await call('POST', '/v1/mandates', { plan_id: plan.plan_id, customer_ref: 'tg_demo', network: 'bsc' })
Bun.serve({ hostname: '127.0.0.1', port, fetch: app.fetch })
console.log(`open network: ${open.sign_url}`)
console.log(`fixed bsc:    ${bsc.sign_url}`)
