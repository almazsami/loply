// Testnet sandbox: play the merchant and the customer against a running backend. Run from backend/:
//   bun run sandbox api <merchantId> <METHOD> <path> ['<json>']   a signed API call as the merchant
//   bun run sandbox sign <mandateId>                               the customer signs (stand-in for checkout, stage 5a)
//   bun run sandbox receiver [port]                                local webhook receiver, verifies signatures
//   bun run sandbox gas <network> <FROM_ROLE> <TO_ROLE> <amount>   move testnet gas between our test keys
// Merchant secrets: ~/.loply/merchants/<id>.env. Test keys: ~/.loply/testnet.env. Nothing secret
// is printed; keys never appear on a command line.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createPublicClient, createWalletClient, defineChain, fallback, http, parseEther, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import { hmacHex } from '../api/secrets'
import { signedPayload } from '../api/auth'
import { loadNetworks } from '../chains/networks'
import { providerEnv } from '../chains/provider-env'
import { createPrisma } from '../db'
import { localDatabaseUrl } from '../local-db'

const [command, ...args] = process.argv.slice(2)
const networks = loadNetworks(providerEnv())
if (networks.some((n) => !n.testnet)) throw new Error('the sandbox is for testnets only')

function envFile(file: string): Record<string, string> {
  if (!existsSync(file)) throw new Error(`${file} not found`)
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .flatMap((l) => {
        const i = l.indexOf('=')
        return i > 0 ? [[l.slice(0, i).trim(), l.slice(i + 1).trim()]] : []
      }),
  )
}
const testKeys = () => envFile(join(homedir(), '.loply', 'testnet.env'))
const merchantEnv = (id: string) => envFile(join(homedir(), '.loply', 'merchants', `${id}.env`))

function clients(networkId: string, key: Hex) {
  const n = networks.find((x) => x.id === networkId)
  if (!n) throw new Error(`unknown or disabled network ${networkId}`)
  const chain = defineChain({ id: n.chainId, name: n.id, nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 }, rpcUrls: { default: { http: [...n.rpcUrls] } } })
  const transport = fallback(n.rpcUrls.map((u) => http(u, { timeout: 15_000 })))
  const account = privateKeyToAccount(key)
  const fees = n.minPriorityFeeWei ? { maxPriorityFeePerGas: n.minPriorityFeeWei, maxFeePerGas: n.minPriorityFeeWei * 3n } : {}
  return { n, account, fees, pub: createPublicClient({ chain, transport }), wallet: createWalletClient({ account, chain, transport }) }
}

const erc20 = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const
const createMandateAbi = [
  {
    type: 'function',
    name: 'createMandate',
    stateMutability: 'nonpayable',
    inputs: [
      { type: 'address' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'uint32' },
      { type: 'uint16' },
      { type: 'uint40' },
      { type: 'bytes32' },
    ],
    outputs: [{ type: 'uint256' }],
  },
] as const

async function api(merchantId: string, method: string, path: string, body?: string) {
  const env = merchantEnv(merchantId)
  const ts = String(Math.floor(Date.now() / 1000))
  const raw = body ?? ''
  const key = method.toUpperCase() === 'POST' ? crypto.randomUUID() : ''
  const headers: Record<string, string> = {
    'x-merchant-id': merchantId,
    'x-timestamp': ts,
    'x-signature': hmacHex(env.LOPLY_API_SECRET!, signedPayload(ts, method, path, raw, key)),
  }
  if (raw) headers['content-type'] = 'application/json'
  if (key) headers['idempotency-key'] = key
  const base = process.env.LOPLY_API_URL ?? 'http://127.0.0.1:3000'
  const res = await fetch(base + path, { method: method.toUpperCase(), headers, body: raw || undefined })
  console.log(res.status, JSON.stringify(await res.json(), null, 2))
}

/** The customer's side of checkout: createMandate with exactly the terms the backend expects. */
async function sign(mandateId: string, pick?: { chain?: string; token?: string }) {
  const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
  try {
    const m = await prisma.mandate.findUniqueOrThrow({ where: { id: mandateId } })
    if (m.status !== 'pending') throw new Error(`mandate ${mandateId} is ${m.status}`)
    // An open-network link (ADR 0009): the payer's pick, here from the command line.
    const networkId = m.network ?? networks.find((x) => x.chain === pick?.chain)?.id
    if (!networkId) throw new Error('this link leaves the network to the payer: sign <mandateId> <bsc|polygon> [USDT|USDC]')
    const price = await prisma.planPrice.findFirstOrThrow({ where: { planId: m.planId, network: networkId, ...(m.token || pick?.token ? { token: m.token ?? pick!.token } : {}) } })
    const { n, account, fees, pub, wallet } = clients(networkId, testKeys().PAYER_PRIVATE_KEY as Hex)
    const token = price.tokenAddress as Address
    const amount = BigInt(price.amount.toFixed(0))
    const allowance = await pub.readContract({ address: token, abi: erc20, functionName: 'allowance', args: [account.address, n.mandates!] })
    if (allowance < amount * BigInt(Math.max(1, m.expectedMaxCycles))) {
      const h = await wallet.writeContract({ address: token, abi: erc20, functionName: 'approve', args: [n.mandates!, 2n ** 255n], ...fees })
      await pub.waitForTransactionReceipt({ hash: h })
      console.log(`approve: ${h}`)
    }
    const block = await pub.getBlock({ blockTag: 'latest' })
    const expiry = Number(block.timestamp) + 400 * 86_400
    const h = await wallet.writeContract({
      address: n.mandates!,
      abi: createMandateAbi,
      functionName: 'createMandate',
      args: [token, BigInt((m.expectedPrice ?? price.price).toFixed(0)), BigInt((m.expectedCap ?? price.cap).toFixed(0)), m.expectedPeriod, m.expectedMaxCycles, expiry, m.checkoutRef as Hex],
      ...fees,
    })
    const r = await pub.waitForTransactionReceipt({ hash: h })
    console.log(`createMandate: ${h} (${r.status}); the worker activates it once the block is final`)
  } finally {
    await prisma.$disconnect()
  }
}

function receiver(port: number) {
  const ids = new Set<string>()
  Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(req) {
      const body = await req.text()
      const secretFor = (merchant: string | undefined) => (merchant ? merchantEnv(merchant).LOPLY_WEBHOOK_SECRET : undefined)
      const merchant = new URL(req.url).searchParams.get('merchant') ?? process.env.LOPLY_MERCHANT_ID
      const secret = secretFor(merchant ?? undefined) ?? ''
      const [t, v1] = (req.headers.get('x-loply-signature') ?? '').split(',').map((p) => p.split('=')[1] ?? '')
      const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest()
      const ok = v1!.length === 64 && timingSafeEqual(expected, Buffer.from(v1!, 'hex')) && Math.abs(Date.now() / 1000 - Number(t)) < 300
      const e = JSON.parse(body) as { event: string; event_id: string; data?: { status?: string } }
      const repeat = ids.has(e.event_id)
      ids.add(e.event_id)
      console.log(`${new Date().toISOString()}  ${ok ? 'signature ok ' : 'BAD SIGNATURE'}  ${e.event.padEnd(20)} ${e.event_id}${repeat ? '  (repeat delivery)' : ''}`)
      return new Response(null, { status: ok ? 204 : 401 })
    },
  })
  console.log(`webhook receiver on http://127.0.0.1:${port}/hook?merchant=<merchantId>`)
}

async function gas(networkId: string, from: string, to: string, amount: string) {
  const keys = testKeys()
  const key = keys[`${from}_PRIVATE_KEY`] as Hex | undefined
  const dest = keys[`${to}_ADDRESS`] as Address | undefined
  if (!key || !dest) throw new Error(`unknown role ${!key ? from : to} (roles: DEPLOYER, KEEPER, TREASURY, PAYER, PAYOUT, MERCHANT)`)
  const { fees, pub, wallet } = clients(networkId, key)
  const h = await wallet.sendTransaction({ to: dest, value: parseEther(amount), ...fees })
  const r = await pub.waitForTransactionReceipt({ hash: h })
  console.log(`${networkId}: ${amount} native ${from} → ${to}: ${h} (${r.status})`)
}

async function main() {
  if (command === 'api' && args[0] && args[1] && args[2]) return api(args[0], args[1], args[2], args[3])
  if (command === 'sign' && args[0]) return sign(args[0], { chain: args[1], token: args[2] })
  if (command === 'receiver') return receiver(Number(args[0] ?? 4000))
  if (command === 'gas' && args.length === 4) return gas(args[0]!, args[1]!.toUpperCase(), args[2]!.toUpperCase(), args[3]!)
  throw new Error('usage: bun run sandbox <api|sign|receiver|gas> ...')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message.split('\n')[0] : 'failed')
  process.exitCode = 1
})
