// The checkout page end to end on a throwaway anvil and a throwaway database: the real contract, a
// USDT0-like permit token, the sponsor and the worker in this process, and a test wallet the page can
// talk to through /__wallet (anvil's public development keys only; never on a real network).
// Usage (from backend/):
//   DATABASE_URL=<throwaway> bun scripts/preview-anvil.ts <sponsored|payer> [port]
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { createWalletClient, http, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { createApp } from '../src/app'
import { artifact } from '../src/chains/evm/anvil-harness'
import { ONE } from '../src/chains/evm/anvil-fixture'
import { validateNetwork } from '../src/chains/networks'
import { createCheckoutChain } from '../src/checkout/chain'
import { createSponsor } from '../src/checkout/sponsor'
import { createSponsorWriter } from '../src/checkout/sponsor-writer'
import { createPrisma } from '../src/db'
import { deployWorld } from '../src/keeper/anvil-world'
import { localDatabaseUrl } from '../src/local-db'

const url = process.env.DATABASE_URL ?? ''
if (!url || url === localDatabaseUrl || url.includes(':54329/')) throw new Error('preview needs a throwaway DATABASE_URL, never the sandbox database')
const mode = process.argv[2] === 'payer' ? 'payer' : 'sponsored'
const port = Number(process.argv[3] ?? 3101)
const prisma = createPrisma(url)

// A fresh network id per run: a new anvil restarts its blocks, which an old cursor would read as a reorg.
const d = await deployWorld(prisma, `preview-${mode}-${randomUUID().slice(0, 6)}`)
const t = await artifact('TestUSD.sol', 'TestUSD')
const testUsd = await d.f.node.deploy(t.abi, t.bytecode, [])
await d.f.node.send(d.f.onMandates('admin', 'setTokenAllowed', [testUsd, true]))
d.f.network = validateNetwork({
  ...d.f.network,
  checkoutGas: mode,
  tokens: { USDT: { address: testUsd, decimals: 6, permit: { name: 'Loply Test USD (worthless)', version: '1', domain: 'salt' } } },
})
const w = await d.world()
const base = `http://127.0.0.1:${port}/m/`
const app = createApp({
  prisma,
  checkout: { prisma, networks: [w.network], chains: new Map([[w.network.id, createCheckoutChain(w.network)]]), checkoutBaseUrl: base },
  checkoutPage: { dir: resolve(import.meta.dir, '../../checkout/dist') },
})
const md = await w.call('POST', '/v1/mandates', { plan_id: w.plan.plan_id, customer_ref: `tg_${randomUUID().slice(0, 6)}` })

// The payer: tokens; native coin only when the payer pays the gas.
const payerKey = generatePrivateKey()
const payer = privateKeyToAccount(payerKey)
await d.f.node.send(d.f.node.wallet(d.f.accounts.admin).writeContract({ address: testUsd, abi: t.abi, functionName: 'mint', args: [payer.address, 10n * ONE] }))
if (mode === 'payer') await d.f.node.testClient.setBalance({ address: payer.address, value: 10n ** 17n })
const sponsorKey = generatePrivateKey()
await d.f.node.testClient.setBalance({ address: privateKeyToAccount(sponsorKey).address, value: 10n ** 18n })
const sponsor = createSponsor({ prisma, network: w.network, writer: createSponsorWriter(w.network, sponsorKey), log: (l) => console.log(JSON.stringify(l)) })
const payerWallet = createWalletClient({ account: payer, transport: http(d.f.node.url) })

/** A test wallet behind EIP-1193: signs with the payer's key, everything else goes to anvil. */
async function walletRpc(method: string, params: unknown[]): Promise<unknown> {
  const chainHex = `0x${w.network.chainId.toString(16)}`
  switch (method) {
    case 'eth_requestAccounts':
    case 'eth_accounts':
      return [payer.address]
    case 'eth_chainId':
      return chainHex
    case 'wallet_switchEthereumChain':
      if ((params[0] as { chainId: string }).chainId !== chainHex) throw Object.assign(new Error('unknown chain'), { code: 4902 })
      return null
    case 'eth_signTypedData_v4': {
      const data = JSON.parse(params[1] as string)
      const { EIP712Domain: _, ...types } = data.types
      return payer.signTypedData({ domain: data.domain, types, primaryType: data.primaryType, message: data.message })
    }
    case 'eth_sendTransaction': {
      const tx = params[0] as { to: Hex; data: Hex }
      return payerWallet.sendTransaction({ to: tx.to, data: tx.data, chain: null })
    }
    default: {
      const res = await fetch(d.f.node.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
      const json = await res.json()
      if (json.error) throw Object.assign(new Error(json.error.message), { code: json.error.code })
      return json.result
    }
  }
}

Bun.serve({
  hostname: '127.0.0.1',
  port,
  async fetch(req) {
    if (new URL(req.url).pathname === '/__wallet') {
      const { method, params } = await req.json()
      try {
        return Response.json({ result: await walletRpc(method, params ?? []) })
      } catch (error) {
        return Response.json({ error: { code: (error as { code?: number }).code ?? -32000, message: String((error as Error).message) } })
      }
    }
    return app.fetch(req)
  },
})

// The background a deployment runs: sponsor and worker (confirmations, binding, settlement).
setInterval(async () => {
  try {
    await sponsor.tick()
    await w.worker()
  } catch (error) {
    console.log(JSON.stringify({ level: 'error', error: (error as Error).message.slice(0, 200) }))
  }
}, 2_000)
console.log(`mode: ${mode}`)
console.log(`link: ${base}${String(md.sign_url).split("/m/")[1]}`)
console.log(`payer: ${payer.address}`)
