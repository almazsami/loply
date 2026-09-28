import { afterAll, beforeAll, expect, test } from 'bun:test'

import type { Abi, Address } from 'viem'

import { createApp } from '../app'
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { accounts, artifact, startAnvil } from '../chains/evm/anvil-harness'
import { loadNetworks, validateNetwork } from '../chains/networks'

let node: Awaited<ReturnType<typeof startAnvil>>
let app: ReturnType<typeof createApp>
let mandates: Address

beforeAll(async () => {
  node = await startAnvil(97)
  const m = await artifact('LoplyMandates.sol', 'LoplyMandates')
  const t = await artifact('Tokens.sol', 'MockToken')
  const { admin, keeper, guardian, treasury, payer } = accounts
  mandates = await node.deploy(m.abi, m.bytecode, [admin.address, keeper.address, guardian.address, treasury.address])
  const token = await node.deploy(t.abi, t.bytecode, [6])
  const write = (from: typeof admin, address: Address, abi: Abi, functionName: string, args: unknown[]) =>
    node.send(node.wallet(from).writeContract({ address, abi, functionName, args }))
  await write(admin, mandates, m.abi, 'setTokenAllowed', [token, true])
  await write(payer, token, t.abi, 'mint', [payer.address, 100_000_000n])
  await write(payer, token, t.abi, 'approve', [mandates, 2n ** 256n - 1n])
  const expiry = Number((await node.publicClient.getBlock()).timestamp) + 365 * 86_400
  await write(payer, mandates, m.abi, 'createMandate', [token, 4_000_000n, 8_000_000n, 25 * 86_400, 0, expiry, `0x${'00'.repeat(32)}`])

  const base = loadNetworks({ LOPLY_NETWORKS: 'bsc-testnet', RPC_URLS_BSC_TESTNET: node.url })[0]!
  const network = validateNetwork({ ...base, mandates, tokens: { USDT: { address: token, decimals: 6 } } })
  app = createApp({
    prisma: { $queryRaw: (async () => []) as never },
    chains: new Map([['bsc-testnet', { adapter: createEvmAdapter(network), network }]]),
    exposeInternal: true,
  })
})

afterAll(() => node?.stop())

test('end to end: real contract, real adapter, HTTP answer', async () => {
  const res = await app.request(`/internal/chain/mandates/bsc-testnet:${mandates}:1?amount=4000000`)
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.onchain).toMatchObject({ status: 'active', payer: accounts.payer.address, price: '4000000', cap_per_period: '8000000' })
  expect(body.preview).toEqual({ amount: '4000000', ok: true, reason: 'None' })
})

test('end to end: above the cap is refused with the contract reason', async () => {
  const res = await app.request(`/internal/chain/mandates/bsc-testnet:${mandates}:1?amount=8000001`)
  expect((await res.json()).preview).toEqual({ amount: '8000001', ok: false, reason: 'AmountAboveCap' })
})

test('end to end: unknown mandate id is 404', async () => {
  expect((await app.request(`/internal/chain/mandates/bsc-testnet:${mandates}:42`)).status).toBe(404)
})
