import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'

import type { Hex } from 'viem'

import { ChainUnavailableError, type ChainAdapter } from '../chains/adapter'
import { deployFixture, ONE, PRICE, type Fixture } from '../chains/evm/anvil-fixture'
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { createPrisma } from '../db'
import { createConfirmationService, type ConfirmationOptions } from './service'

// Scenarios of confirmation-service-spec §7 on a throwaway anvil and the throwaway test database.

const prisma = createPrisma(Bun.env.DATABASE_URL!)
let f: Fixture
let mandateId: bigint
let startBlock: bigint

beforeAll(async () => {
  f = await deployFixture()
})
afterAll(async () => {
  f?.stop()
  await prisma.$disconnect()
})

beforeEach(async () => {
  const network = f.network.id
  // Final rows are immutable by trigger; this database is throwaway, so bypass it for cleanup only.
  await prisma.$executeRawUnsafe('ALTER TABLE chain_event DISABLE TRIGGER chain_event_final_is_immutable')
  await prisma.chainEvent.deleteMany({ where: { network } })
  await prisma.$executeRawUnsafe('ALTER TABLE chain_event ENABLE TRIGGER chain_event_final_is_immutable')
  await prisma.chainCursor.deleteMany({ where: { network } })
  await prisma.chainHalt.deleteMany({ where: { network } })
  await prisma.chainIncident.deleteMany({ where: { network } })
  // A fresh mandate per test: the contract's cap per period would refuse charges across tests.
  mandateId = await f.createFundedMandate()
  // Each test watches only what it does itself.
  startBlock = (await head()) + 1n
})

const head = () => f.node.publicClient.getBlockNumber({ cacheTime: 0 })
const service = (extra: Partial<ConfirmationOptions> = {}) =>
  createConfirmationService({
    prisma,
    adapter: createEvmAdapter(f.network),
    startBlock,
    log: () => {},
    ...extra,
  })
/** Anvil tags `finalized` two blocks behind the head. */
const finalize = () => f.node.testClient.mine({ blocks: 3 })
const rows = () =>
  prisma.chainEvent.findMany({ where: { network: f.network.id }, orderBy: [{ blockNumber: 'asc' }, { id: 'asc' }] })
const finalCharges = async () => (await rows()).filter((r) => r.kind === 'charged' && r.status === 'final')
const cursorsNow = () => prisma.chainCursor.findMany({ where: { network: f.network.id }, orderBy: { kind: 'asc' } })
const treasuryBalance = async () =>
  (await f.node.publicClient.readContract({
    address: f.token,
    abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }],
    functionName: 'balanceOf',
    args: [f.accounts.treasury.address],
  })) as bigint
const sum = (values: { amount: unknown }[]) => values.reduce((acc, r) => acc + BigInt(String(r.amount)), 0n)

test('1. one charge is one row: confirming first, final after the network finalizes it', async () => {
  const receipt = await f.node.send(f.charge(mandateId, PRICE, f.ref(101)))
  await service().catchUp()
  let [row] = await rows()
  expect(row!.status).toBe('seen')

  await finalize()
  await service().catchUp()
  const all = await rows()
  expect(all).toHaveLength(1)
  row = all[0]
  expect(row!.status).toBe('final')
  expect(row!.kind).toBe('charged')
  expect(BigInt(String(row!.amount))).toBe(PRICE)
  expect(row!.eventId).toBe(`${receipt.transactionHash}:${receipt.logs.at(-1)!.logIndex}`)
  expect(row!.blockHash).toBe(receipt.blockHash)
})

test('2. ten runs over the same blocks leave exactly one row', async () => {
  await f.node.send(f.charge(mandateId, PRICE, f.ref(102)))
  await finalize()
  for (let i = 0; i < 10; i += 1) await service().catchUp()
  // Even with the cursors wiped, re-reading everything does not create a second row.
  await prisma.chainCursor.deleteMany({ where: { network: f.network.id } })
  for (let i = 0; i < 10; i += 1) await service().catchUp()
  expect(await rows()).toHaveLength(1)
  expect(await finalCharges()).toHaveLength(1)
})

test('3. two charges in one block are two rows with their own amounts', async () => {
  await f.node.testClient.setAutomine(false)
  await f.charge(mandateId, 3n * ONE, f.ref(103))
  await f.charge(mandateId, 1n * ONE, f.ref(104))
  await f.node.testClient.mine({ blocks: 1 })
  await f.node.testClient.setAutomine(true)
  await finalize()
  await service().catchUp()
  const charges = await finalCharges()
  expect(charges.map((r) => [(r.payload as { chargeRef: string }).chargeRef, BigInt(String(r.amount))])).toEqual([
    [f.ref(103), 3n * ONE],
    [f.ref(104), 1n * ONE],
  ])
  expect(charges[0]!.blockNumber).toBe(charges[1]!.blockNumber)
})

test('4a. a crash inside a range leaves nothing half-written; the restart finishes the job', async () => {
  await f.node.send(f.charge(mandateId, PRICE, f.ref(105)))
  await finalize()
  const crashing = service({
    beforeCommit: async () => {
      throw new Error('process killed')
    },
  })
  await expect(crashing.runOnce()).rejects.toThrow('process killed')
  expect(await rows()).toHaveLength(0)
  const before = await cursorsNow()
  expect(before.every((c) => c.blockNumber === startBlock - 1n)).toBe(true)

  await service().catchUp()
  expect(await finalCharges()).toHaveLength(1)
})

test('4b. restarting between every block gives the same result as one run', async () => {
  for (let i = 0; i < 3; i += 1) await f.node.send(f.charge(mandateId, ONE, f.ref(110 + i)))
  await f.node.send(f.strayTransfer(ONE))
  await finalize()
  for (let i = 0; i < 40; i += 1) await service({ maxRange: 1n }).runOnce()
  const oneBlockAtATime = (await rows()).map((r) => [r.eventId, r.status])
  expect(oneBlockAtATime).toHaveLength(4)

  await beforeEachAgain()
  await service().catchUp()
  expect((await rows()).map((r) => [r.eventId, r.status])).toEqual(oneBlockAtATime)
})

test('5a. a reorg that drops a charge: the row is reverted, never final, and money matches the chain', async () => {
  const balanceBefore = await treasuryBalance()
  await f.node.send(f.charge(mandateId, PRICE, f.ref(120)))
  await service().catchUp()
  expect((await rows())[0]!.status).toBe('seen')

  await f.node.testClient.request({ method: 'anvil_reorg' as never, params: [1, []] as never })
  await finalize()
  await service().catchUp()

  const [row] = await rows()
  expect(row!.status).toBe('reverted_by_reorg')
  expect(await finalCharges()).toHaveLength(0)
  // Nothing credited, and nothing arrived on chain either.
  expect(await treasuryBalance()).toBe(balanceBefore)
  const incidents = await prisma.chainIncident.findMany({ where: { network: f.network.id } })
  expect(incidents.map((i) => i.kind)).toContain('reorg')
})

test('5b. a reorg that re-mines the charge in another block: one final row, credited once', async () => {
  const balanceBefore = await treasuryBalance()
  const snapshot = await f.node.testClient.snapshot()
  const raw = await signedCharge(f.ref(121))
  const first = await f.node.publicClient.waitForTransactionReceipt({
    hash: await f.node.publicClient.sendRawTransaction({ serializedTransaction: raw }),
  })
  await service().catchUp()
  expect((await rows())[0]!.blockHash).toBe(first.blockHash)

  // The fork: the block is replaced by an empty one, and the same transaction lands a block later.
  await f.node.testClient.revert({ id: snapshot })
  await f.node.testClient.mine({ blocks: 1 })
  const second = await f.node.publicClient.waitForTransactionReceipt({
    hash: await f.node.publicClient.sendRawTransaction({ serializedTransaction: raw }),
  })
  expect(second.transactionHash).toBe(first.transactionHash)
  expect(second.blockHash).not.toBe(first.blockHash)
  await finalize()
  await service().catchUp()

  const all = await rows()
  expect(all.map((r) => [r.blockHash, r.status])).toEqual([
    [first.blockHash, 'reverted_by_reorg'],
    [second.blockHash, 'final'],
  ])
  expect(sum(await finalCharges())).toBe((await treasuryBalance()) - balanceBefore)
})

test('5c. a reorg below the finalized block halts the network and leaves final rows alone', async () => {
  await f.node.send(f.charge(mandateId, PRICE, f.ref(122)))
  await finalize()
  await service().catchUp()
  expect(await finalCharges()).toHaveLength(1)

  await f.node.testClient.request({ method: 'anvil_reorg' as never, params: [6, []] as never })
  await finalize()
  expect(await service().runOnce()).toEqual({ halted: 'final_reorg' })
  expect(await service().runOnce()).toEqual({ halted: 'final_reorg' })
  expect(await finalCharges()).toHaveLength(1)
})

test('5d. finality going backwards halts the network', async () => {
  await finalize()
  await service().catchUp()
  const real = createEvmAdapter(f.network)
  const lying: ChainAdapter = {
    ...real,
    tip: async () => {
      const tip = await real.tip()
      return { ...tip, finalized: await real.blockAt(startBlock - 1n) }
    },
  }
  expect(await service({ adapter: lying }).runOnce()).toEqual({ halted: 'finality_regressed' })
})

test('6. a node error moves no cursor and writes nothing', async () => {
  await service().catchUp() // cursors exist and are at the head
  await f.node.send(f.charge(mandateId, PRICE, f.ref(130)))
  await finalize()
  const before = await cursorsNow()

  const real = createEvmAdapter(f.network)
  const failing: ChainAdapter = {
    ...real,
    events: async () => {
      throw new ChainUnavailableError('nodes down')
    },
  }
  await expect(service({ adapter: failing }).runOnce()).rejects.toThrow('nodes down')
  expect(await cursorsNow()).toEqual(before)
  expect(await rows()).toHaveLength(0)

  const dead = createEvmAdapter({ ...f.network, rpcUrls: ['http://127.0.0.1:1'] })
  await expect(service({ adapter: dead }).runOnce()).rejects.toThrow(ChainUnavailableError)
  expect(await cursorsNow()).toEqual(before)

  // Once a node answers again, the charge is picked up: skipped blocks are never skipped payments.
  await service().catchUp()
  expect(await finalCharges()).toHaveLength(1)
})

test('7. a transfer to the treasury outside a mandate is unattributed and is not a charge', async () => {
  await f.node.send(f.strayTransfer(2n * ONE))
  await finalize()
  await service().catchUp()
  const [row] = await rows()
  expect(row!.kind).toBe('treasury_inflow')
  expect(row!.attribution).toBe('unattributed')
  expect(row!.status).toBe('final')
  expect(row!.mandateId).toBeNull()
  expect(await finalCharges()).toHaveLength(0)
})

test('catching up ends on a live chain that never stops producing blocks', async () => {
  const real = createEvmAdapter(f.network)
  const busy: ChainAdapter = {
    ...real,
    tip: async () => {
      await f.node.testClient.mine({ blocks: 1 }) // a new block every time anyone looks
      return real.tip()
    },
  }
  const reports = await service({ adapter: busy }).catchUp(50)
  expect(reports.length).toBeLessThan(5)
})

test('catching up stops when asked to', async () => {
  await f.node.testClient.mine({ blocks: 20 })
  let runs = 0
  const reports = await service({ maxRange: 1n }).catchUp(100, () => ++runs > 3)
  expect(reports).toHaveLength(3)
})

/** Same cleanup as beforeEach, keeping the start block. */
async function beforeEachAgain() {
  const network = f.network.id
  await prisma.$executeRawUnsafe('ALTER TABLE chain_event DISABLE TRIGGER chain_event_final_is_immutable')
  await prisma.chainEvent.deleteMany({ where: { network } })
  await prisma.$executeRawUnsafe('ALTER TABLE chain_event ENABLE TRIGGER chain_event_final_is_immutable')
  await prisma.chainCursor.deleteMany({ where: { network } })
}

async function signedCharge(chargeRef: Hex) {
  const wallet = f.node.wallet(f.accounts.keeper)
  const { abi } = await import('../chains/evm/anvil-harness').then((h) => h.artifact('LoplyMandates.sol', 'LoplyMandates'))
  const request = await wallet.prepareTransactionRequest({
    to: f.mandates,
    data: (await import('viem')).encodeFunctionData({ abi, functionName: 'charge', args: [mandateId, PRICE, chargeRef] }),
    gas: 300_000n,
  })
  return wallet.signTransaction(request)
}
