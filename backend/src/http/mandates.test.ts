import { expect, test } from 'bun:test'

import { createApp } from '../app'
import {
  ChainMismatchError,
  ChainUnavailableError,
  InvalidMandateRefError,
  type ChainAdapter,
  type MandateState,
} from '../chains/adapter'
import { loadNetworks } from '../chains/networks'

const network = loadNetworks({ LOPLY_NETWORKS: 'bsc-testnet' })[0]!
const ref = `bsc-testnet:${network.mandates}:1`
const db = { $queryRaw: (async () => []) as never }

const mandate: MandateState = {
  ref,
  network: 'bsc-testnet',
  id: 1n,
  status: 'active',
  payer: '0x1111111111111111111111111111111111111111',
  token: { address: network.tokens.USDT!.address, symbol: 'USDT' },
  price: 4_000_000n,
  capPerPeriod: 12_345_678_901_234_567_890n, // beyond 2^53: must survive exactly
  period: 25 * 86_400,
  windowStart: null,
  chargedInWindow: 0n,
  cyclesDone: 0,
  maxCycles: null,
  expiry: 1_822_000_000,
  blockNumber: 133_674_300n,
}

function appWith(adapter: Partial<ChainAdapter>, exposeInternal = true) {
  const calls: string[] = []
  const unused = () => Promise.reject(new Error('not used by the HTTP layer'))
  const full: ChainAdapter = {
    network: 'bsc-testnet',
    tip: unused,
    blockAt: unused,
    events: unused,
    verify: unused,
    payerFunds: unused,
    getMandate: async (r) => {
      calls.push('getMandate')
      return adapter.getMandate ? adapter.getMandate(r) : mandate
    },
    previewCharges: async (reqs) => {
      calls.push('previewCharges')
      return adapter.previewCharges ? adapter.previewCharges(reqs) : reqs.map((req) => ({ req, ok: true, reason: 'None' as const }))
    },
  }
  const app = createApp({ prisma: db, chains: new Map([['bsc-testnet', { adapter: full, network }]]), exposeInternal })
  return { get: (path: string) => app.request(path), calls, app }
}

const url = (query = '') => `/internal/chain/mandates/${ref}${query}`

test('internal routes do not exist unless the server is loopback-only', async () => {
  const { get, calls } = appWith({}, false)
  expect((await get(url('?amount=4000000'))).status).toBe(404)
  expect(calls).toEqual([])
})

test('answers the on-chain state and the charge preview with exact integer amounts', async () => {
  const res = await appWith({}).get(url('?amount=4000000'))
  expect(res.status).toBe(200)
  const body = await res.json()
  expect(body.onchain.price).toBe('4000000')
  expect(body.onchain.cap_per_period).toBe('12345678901234567890')
  expect(body.onchain.token).toEqual({ address: network.tokens.USDT!.address, symbol: 'USDT', decimals: 6 })
  expect(body.onchain.window_start).toBeNull()
  expect(body.preview).toEqual({ amount: '4000000', ok: true, reason: 'None' })
})

test('without amount there is no preview call', async () => {
  const { get, calls } = appWith({})
  expect((await (await get(url())).json()).preview).toBeNull()
  expect(calls).toEqual(['getMandate'])
})

test('a refusal from the contract is passed through with its reason', async () => {
  const res = await appWith({
    previewCharges: async (reqs) => reqs.map((req) => ({ req, ok: false, reason: 'InsufficientAllowance' as const })),
  }).get(url('?amount=4000000'))
  expect((await res.json()).preview).toEqual({ amount: '4000000', ok: false, reason: 'InsufficientAllowance' })
})

test.each(['1.5', '-1', 'abc', '1e6', '007', '', '4000000 '])('amount "%s" is refused before any chain call', async (amount) => {
  const { get, calls } = appWith({})
  const res = await get(url(`?amount=${encodeURIComponent(amount)}`))
  expect(res.status).toBe(400)
  expect((await res.json()).error.code).toBe('INVALID_AMOUNT')
  expect(calls).toEqual([])
})

test('unknown network is 400', async () => {
  const res = await appWith({}).get('/internal/chain/mandates/bsc:0x671c297D970e37d12214bF7723b7892c544732d0:1')
  expect(res.status).toBe(400)
})

test('a missing mandate is 404', async () => {
  expect((await appWith({ getMandate: async () => null }).get(url())).status).toBe(404)
})

test('a reference the adapter refuses is 400', async () => {
  const res = await appWith({
    getMandate: async () => {
      throw new InvalidMandateRefError('not our contract')
    },
  }).get(url())
  expect(res.status).toBe(400)
})

test('an unreachable chain is 503', async () => {
  const res = await appWith({
    getMandate: async () => {
      throw new ChainUnavailableError('down')
    },
  }).get(url())
  expect(res.status).toBe(503)
  expect((await res.json()).error.code).toBe('CHAIN_UNAVAILABLE')
})

test('a node on the wrong chain is 503, never data', async () => {
  const res = await appWith({
    getMandate: async () => {
      throw new ChainMismatchError('chain 56')
    },
  }).get(url())
  expect(res.status).toBe(503)
  expect((await res.json()).error.code).toBe('CHAIN_MISCONFIGURED')
})

test('internal routes answer only requests addressed to a loopback name (DNS rebinding)', async () => {
  const { app } = appWith({})
  expect((await app.request('http://evil.example/internal/chain/mandates/x')).status).toBe(403)
  expect((await app.request('http://127.0.0.1:3000/internal/chain/mandates/x')).status).not.toBe(403)
  expect((await app.request('http://localhost/internal/chain/mandates/x')).status).not.toBe(403)
})
