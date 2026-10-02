import { afterAll, beforeAll, expect, test } from 'bun:test'

import { createPublicClient, custom, http, type PublicClient } from 'viem'

import { ChainMismatchError, type ChainEvent, type Observed } from '../adapter'
import { deployFixture, ONE, PRICE, type Fixture } from './anvil-fixture'
import { createEvmAdapter } from './evm-adapter'

let f: Fixture
let mandateId: bigint

beforeAll(async () => {
  f = await deployFixture()
  mandateId = await f.createFundedMandate()
})
afterAll(() => f?.stop())

const adapter = () => createEvmAdapter(f.network)
const head = () => f.node.publicClient.getBlockNumber({ cacheTime: 0 })
const kinds = (events: Observed[]) => events.map((e) => e.event.kind)
const only = <K extends ChainEvent['kind']>(events: Observed[], kind: K) =>
  events.filter((e) => e.event.kind === kind).map((e) => e.event as Extract<ChainEvent, { kind: K }>)

test('deployment and mandate creation are read from the start block', async () => {
  const events = await adapter().events(f.network.startBlock!, await head())
  expect(kinds(events)).toEqual(['treasury_changed', 'mandate_created'])
  const [created] = only(events, 'mandate_created')
  expect(created!.mandateId).toBe(mandateId)
  expect(created!.price).toBe(PRICE)
  expect(created!.payer).toBe(f.accounts.payer.address)
})

test('one charge is one event with the exact amount and no stray inflow', async () => {
  const from = (await head()) + 1n
  const receipt = await f.node.send(f.charge(mandateId, PRICE))
  const events = await adapter().events(from, await head())
  expect(kinds(events)).toEqual(['charged'])
  const [e] = events
  expect(e!.eventId).toBe(`${receipt.transactionHash}:${receipt.logs.at(-1)!.logIndex}`)
  expect(e!.block).toEqual({ number: receipt.blockNumber, hash: receipt.blockHash })
  expect((e!.event as Extract<ChainEvent, { kind: 'charged' }>).amount).toBe(PRICE)
})

test('two charges in one block stay two events with their own amounts', async () => {
  const second = await f.createFundedMandate()
  const from = (await head()) + 1n
  await f.node.testClient.setAutomine(false)
  const a = await f.charge(second, 3n * ONE, f.ref(21))
  const b = await f.charge(second, 1n * ONE, f.ref(22))
  await f.node.testClient.mine({ blocks: 1 })
  await f.node.testClient.setAutomine(true)
  const [ra, rb] = await Promise.all([a, b].map((hash) => f.node.publicClient.waitForTransactionReceipt({ hash })))
  expect(ra!.blockNumber).toBe(rb!.blockNumber)

  const charges = only(await adapter().events(from, await head()), 'charged')
  expect(charges.map((c) => [c.chargeRef, c.amount])).toEqual([
    [f.ref(21), 3n * ONE],
    [f.ref(22), 1n * ONE],
  ])
})

test('a transfer to the treasury outside a mandate is a separate unexplained inflow', async () => {
  const from = (await head()) + 1n
  await f.node.send(f.strayTransfer(2n * ONE))
  const events = await adapter().events(from, await head())
  expect(kinds(events)).toEqual(['treasury_inflow'])
  const [inflow] = only(events, 'treasury_inflow')
  expect(inflow!.amount).toBe(2n * ONE)
  expect(inflow!.to).toBe(f.accounts.treasury.address)
})

test('tokens leaving the treasury are an outflow, confirmed by the receipt; charges are not outflows', async () => {
  const id = await f.createFundedMandate()
  await f.node.send(f.charge(id, PRICE, f.ref(41)))
  const from = (await head()) + 1n
  const payout = f.accounts.guardian.address
  await f.node.send(f.treasuryTransfer(payout, ONE))
  await f.node.send(f.charge(id, ONE, f.ref(42)))
  const events = await adapter().events(from, await head())
  expect(kinds(events)).toEqual(['treasury_outflow', 'charged'])
  const [out] = only(events, 'treasury_outflow')
  expect(out!.from).toBe(f.accounts.treasury.address)
  expect(out!.to).toBe(payout)
  expect(out!.amount).toBe(ONE)
  await adapter().verify(events[0]!)
})

test('a batch reports each charge and each refusal, and no inflow for its own transfers', async () => {
  const id = await f.createFundedMandate()
  const from = (await head()) + 1n
  // Second item exceeds the cap per period: refused, the first still goes through.
  await f.node.send(f.chargeBatch([id, id], [PRICE, 100n * ONE], [f.ref(31), f.ref(32)]))
  const events = await adapter().events(from, await head())
  expect(kinds(events).sort()).toEqual(['charge_failed', 'charged'])
  expect(only(events, 'charge_failed')[0]!.chargeRef).toBe(f.ref(32))
})

test('a range the node cannot serve is an error, never an empty answer', async () => {
  const broken = createEvmAdapter({ ...f.network, rpcUrls: ['http://127.0.0.1:1'] })
  await expect(broken.events(1n, 2n)).rejects.toThrow('0 of 1 providers answered')
  await expect(adapter().events(5n, 4n)).rejects.toThrow(RangeError)
})

test('tip reports the finalized block behind the head', async () => {
  const tip = await adapter().tip()
  expect(tip.finalized.number).toBeLessThan(tip.latest.number)
  expect((await adapter().blockAt(tip.finalized.number)).hash).toBe(tip.finalized.hash)
})

test('every provider is checked for the chain id, not only the first to answer', async () => {
  const good = createPublicClient({ transport: http(f.node.url) }) as PublicClient
  const otherChain = createPublicClient({
    transport: custom({ request: async (args) => (args.method === 'eth_chainId' ? '0x61' : good.request(args as never)) }),
  }) as PublicClient
  const adapter2 = createEvmAdapter(f.network, undefined, [good, otherChain])
  await expect(adapter2.events(f.network.startBlock!, await head())).rejects.toThrow(ChainMismatchError)
})

test('a provider whose finalized answer is newer than its head is read as having that head', async () => {
  const real = createPublicClient({ transport: http(f.node.url) }) as PublicClient
  const replicas = createPublicClient({
    transport: custom({
      request: async (args) => {
        // `latest` served by a replica three blocks behind.
        if (args.method === 'eth_getBlockByNumber' && (args.params as unknown[])[0] === 'latest') {
          const n = (await real.getBlockNumber({ cacheTime: 0 })) - 3n
          return real.request({ method: 'eth_getBlockByNumber', params: [`0x${n.toString(16)}`, false] } as never)
        }
        return real.request(args as never)
      },
    }),
  }) as PublicClient
  const tip = await createEvmAdapter(f.network, undefined, [replicas]).tip()
  expect(tip.finalized.number).toBeLessThanOrEqual(tip.latest.number)
})

