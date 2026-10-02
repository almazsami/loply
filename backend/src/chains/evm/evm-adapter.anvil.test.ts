import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import type { Abi, Address } from 'viem'

import { ChainMismatchError, InvalidMandateRefError, type ChargeReason } from '../adapter'
import { loadNetworks, validateNetwork, type EvmNetwork } from '../networks'
import { accounts, artifact, startAnvil } from './anvil-harness'
import { createEvmAdapter } from './evm-adapter'

const ONE = 1_000_000n // 1 token with 6 decimals
const PRICE = 4n * ONE
const CAP = 8n * ONE
const DAY = 86_400

let node: Awaited<ReturnType<typeof startAnvil>>
let mandatesAbi: Abi
let tokenAbi: Abi
let mandates: Address
let token: Address
let network: EvmNetwork

beforeAll(async () => {
  node = await startAnvil(80002) // pretend to be Amoy, so the real catalog entry is used
  const m = await artifact('LoplyMandates.sol', 'LoplyMandates')
  const t = await artifact('Tokens.sol', 'MockToken')
  mandatesAbi = m.abi
  tokenAbi = t.abi
  const { admin, keeper, guardian, treasury } = accounts
  mandates = await node.deploy(m.abi, m.bytecode, [admin.address, keeper.address, guardian.address, treasury.address])
  token = await node.deploy(t.abi, t.bytecode, [6])
  await admin_('setTokenAllowed', [token, true])
  const [amoy] = loadNetworks({ LOPLY_NETWORKS: 'polygon-amoy', RPC_URLS_POLYGON_AMOY: node.url })
  network = validateNetwork({ ...amoy!, mandates, tokens: { USDT: { address: token, decimals: 6 } } })
})

afterAll(() => node?.stop())

const admin_ = (functionName: string, args: unknown[]) =>
  node.send(node.wallet(accounts.admin).writeContract({ address: mandates, abi: mandatesAbi, functionName, args }))

const payer_ = (functionName: string, args: unknown[], address = mandates, abi = mandatesAbi) =>
  node.send(node.wallet(accounts.payer).writeContract({ address, abi, functionName, args }))

const keeperCharge = (id: bigint, amount: bigint) =>
  node.send(
    node.wallet(accounts.keeper).writeContract({
      address: mandates,
      abi: mandatesAbi,
      functionName: 'charge',
      args: [id, amount, `0x${'ab'.repeat(32)}`],
    }),
  )

async function now() {
  return Number((await node.publicClient.getBlock()).timestamp)
}

/** Creates a mandate for the payer and returns its id. */
async function createMandate({ maxCycles = 0, expiresIn = 365 * DAY, period = 25 * DAY } = {}) {
  await payer_('createMandate', [token, PRICE, CAP, period, maxCycles, (await now()) + expiresIn, `0x${'00'.repeat(32)}`])
  const count = (await node.publicClient.readContract({
    address: mandates,
    abi: mandatesAbi,
    functionName: 'mandateCount',
  })) as bigint
  return count
}

const ref = (id: bigint) => `polygon-amoy:${mandates}:${id}`

async function preview(id: bigint, amount: bigint): Promise<{ ok: boolean; reason: ChargeReason }> {
  const [result] = await createEvmAdapter(network).previewCharges([{ mandate: ref(id), amount, chargeRef: 'c' }])
  return { ok: result!.ok, reason: result!.reason }
}

async function fundPayer(amount: bigint, approve: bigint) {
  await payer_('mint', [accounts.payer.address, amount], token, tokenAbi)
  await payer_('approve', [mandates, approve], token, tokenAbi)
}

describe('getMandate', () => {
  test('reads a real mandate with integer amounts and its token symbol', async () => {
    const id = await createMandate({ maxCycles: 12 })
    const m = await createEvmAdapter(network).getMandate(ref(id))
    expect(m).not.toBeNull()
    expect(m!.status).toBe('active')
    expect(m!.payer).toBe(accounts.payer.address)
    expect(m!.token).toEqual({ address: token, symbol: 'USDT' })
    expect(m!.price).toBe(PRICE)
    expect(m!.capPerPeriod).toBe(CAP)
    expect(typeof m!.price).toBe('bigint')
    expect(m!.period).toBe(25 * DAY)
    expect(m!.maxCycles).toBe(12)
    expect(m!.windowStart).toBeNull()
    expect(m!.chargedInWindow).toBe(0n)
  })

  test('returns null for an id that does not exist', async () => {
    expect(await createEvmAdapter(network).getMandate(ref(999_999n))).toBeNull()
  })

  test('reports cancellation', async () => {
    const id = await createMandate()
    await payer_('cancelByPayer', [id])
    expect((await createEvmAdapter(network).getMandate(ref(id)))!.status).toBe('cancelled')
  })
})

describe('previewCharges: every contract reason', () => {
  test('None: funded and approved', async () => {
    await fundPayer(100n * ONE, 2n ** 256n - 1n)
    expect(await preview(await createMandate(), PRICE)).toEqual({ ok: true, reason: 'None' })
  })

  test('MandateNotFound', async () => {
    expect(await preview(999_999n, PRICE)).toEqual({ ok: false, reason: 'MandateNotFound' })
  })

  test('MandateCancelled', async () => {
    const id = await createMandate()
    await payer_('cancelByPayer', [id])
    expect((await preview(id, PRICE)).reason).toBe('MandateCancelled')
  })

  test('ZeroAmount', async () => {
    expect((await preview(await createMandate(), 0n)).reason).toBe('ZeroAmount')
  })

  test('AmountAboveCap', async () => {
    expect((await preview(await createMandate(), CAP + 1n)).reason).toBe('AmountAboveCap')
  })

  test('PeriodLimitExceeded after a charge in the same window', async () => {
    await fundPayer(100n * ONE, 2n ** 256n - 1n)
    const id = await createMandate()
    await keeperCharge(id, PRICE)
    expect((await preview(id, PRICE + 1n)).reason).toBe('PeriodLimitExceeded')
    expect((await preview(id, PRICE)).reason).toBe('None') // exactly up to the cap is allowed
  })

  test('ChargesExhausted once maxCycles windows were used', async () => {
    await fundPayer(100n * ONE, 2n ** 256n - 1n)
    const id = await createMandate({ maxCycles: 1, period: DAY })
    await keeperCharge(id, PRICE)
    await node.testClient.increaseTime({ seconds: DAY })
    await node.testClient.mine({ blocks: 1 })
    expect((await preview(id, PRICE)).reason).toBe('ChargesExhausted')
  })

  test('MandateExpired', async () => {
    const id = await createMandate({ expiresIn: DAY })
    await node.testClient.increaseTime({ seconds: DAY })
    await node.testClient.mine({ blocks: 1 })
    expect((await preview(id, PRICE)).reason).toBe('MandateExpired')
  })

  test('InsufficientAllowance', async () => {
    await fundPayer(100n * ONE, PRICE - 1n)
    expect((await preview(await createMandate(), PRICE)).reason).toBe('InsufficientAllowance')
    await payer_('approve', [mandates, 2n ** 256n - 1n], token, tokenAbi)
  })

  test('InsufficientBalance', async () => {
    const balance = (await node.publicClient.readContract({
      address: token,
      abi: tokenAbi,
      functionName: 'balanceOf',
      args: [accounts.payer.address],
    })) as bigint
    // A cap large enough to ask for more than the payer holds.
    await payer_('createMandate', [token, balance + 1n, balance + 1n, 25 * DAY, 0, (await now()) + DAY * 30, `0x${'00'.repeat(32)}`])
    const id = (await node.publicClient.readContract({ address: mandates, abi: mandatesAbi, functionName: 'mandateCount' })) as bigint
    expect((await preview(id, balance + 1n)).reason).toBe('InsufficientBalance')
  })

  test('TokenNotAllowed', async () => {
    const id = await createMandate()
    await admin_('setTokenAllowed', [token, false])
    try {
      expect((await preview(id, PRICE)).reason).toBe('TokenNotAllowed')
    } finally {
      await admin_('setTokenAllowed', [token, true])
    }
  })

  test('Paused', async () => {
    const id = await createMandate()
    await admin_('pause', [])
    try {
      expect((await preview(id, PRICE)).reason).toBe('Paused')
    } finally {
      await admin_('unpause', [])
    }
  })
})

describe('refusals', () => {
  test('a reference to any other contract is refused before any call', async () => {
    const other = await node.deploy(
      (await artifact('LoplyMandates.sol', 'LoplyMandates')).abi,
      (await artifact('LoplyMandates.sol', 'LoplyMandates')).bytecode,
      [accounts.admin.address, accounts.keeper.address, accounts.guardian.address, accounts.treasury.address],
    )
    const adapter = createEvmAdapter(network)
    await expect(adapter.getMandate(`polygon-amoy:${other}:1`)).rejects.toThrow(InvalidMandateRefError)
    await expect(adapter.previewCharges([{ mandate: `polygon-amoy:${other}:1`, amount: 1n, chargeRef: 'c' }])).rejects.toThrow(
      InvalidMandateRefError,
    )
  })

  test.each(['bsc-testnet:MANDATES:1', 'polygon-amoy:MANDATES:0', 'polygon-amoy:MANDATES:01', 'polygon-amoy:MANDATES:-1', 'polygon-amoy:MANDATES:1:x'])(
    'malformed reference %s is refused',
    async (template) => {
      await expect(createEvmAdapter(network).getMandate(template.replace('MANDATES', mandates))).rejects.toThrow(InvalidMandateRefError)
    },
  )

  test('a negative amount is refused', async () => {
    await expect(createEvmAdapter(network).previewCharges([{ mandate: ref(1n), amount: -1n, chargeRef: 'c' }])).rejects.toThrow(
      InvalidMandateRefError,
    )
  })

  test('a node on the wrong chain is refused, never read', async () => {
    const [bscTestnet] = loadNetworks({ LOPLY_NETWORKS: 'bsc-testnet', RPC_URLS_BSC_TESTNET: node.url })
    const wrong = validateNetwork({ ...bscTestnet!, mandates })
    await expect(createEvmAdapter(wrong).getMandate(`bsc-testnet:${mandates}:1`)).rejects.toThrow(ChainMismatchError)
    await expect(
      createEvmAdapter(wrong).previewCharges([{ mandate: `bsc-testnet:${mandates}:1`, amount: 1n, chargeRef: 'c' }]),
    ).rejects.toThrow(ChainMismatchError)
  })

  test('an unreachable node turns previews into ChainUnavailable, not ok', async () => {
    const dead = { ...network, rpcUrls: ['http://127.0.0.1:1'] }
    const [result] = await createEvmAdapter(dead).previewCharges([{ mandate: ref(1n), amount: PRICE, chargeRef: 'c' }])
    expect(result).toMatchObject({ ok: false, reason: 'ChainUnavailable' })
  })

  test('payerFunds reads balance and allowance to our contract; only configured tokens', async () => {
    const fresh = accounts.guardian.address // never funded by other tests
    const before = await createEvmAdapter(network).payerFunds(token, fresh)
    expect(before).toMatchObject({ balance: 0n, allowance: 0n })
    const after = await createEvmAdapter(network).payerFunds(token, accounts.payer.address)
    expect(after.balance).toBeGreaterThan(0n)
    expect(after.allowance).toBeGreaterThan(0n)
    await expect(createEvmAdapter(network).payerFunds(mandates, accounts.payer.address)).rejects.toThrow(InvalidMandateRefError)
  })
})

