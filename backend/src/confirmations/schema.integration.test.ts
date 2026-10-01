import { afterAll, beforeEach, expect, test } from 'bun:test'

import { createPrisma } from '../db'

// Guards the database enforces on its own, so a bug in the service cannot pay twice.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

// Prisma queries are lazy thenables; bun's `rejects` needs a real promise.
const run = <T>(query: PromiseLike<T>) => Promise.resolve().then(() => query)

const network = 'schema-test'
const base = {
  network,
  eventId: '0xabc:0',
  blockNumber: 10n,
  txHash: '0xabc',
  kind: 'charged',
  amount: '4000000',
  payload: {},
}

beforeEach(async () => {
  // Final rows are immutable by trigger; the test database is throwaway, so bypass it here only.
  await prisma.$executeRawUnsafe('ALTER TABLE chain_event DISABLE TRIGGER chain_event_final_is_immutable')
  await prisma.chainEvent.deleteMany({ where: { network } })
  await prisma.$executeRawUnsafe('ALTER TABLE chain_event ENABLE TRIGGER chain_event_final_is_immutable')
})

test('the same event in the same block is stored once', async () => {
  const row = { ...base, blockHash: '0xb1', status: 'seen' }
  await prisma.chainEvent.createMany({ data: [row], skipDuplicates: true })
  const again = await prisma.chainEvent.createMany({ data: [row, row], skipDuplicates: true })
  expect(again.count).toBe(0)
  expect(await prisma.chainEvent.count({ where: { network } })).toBe(1)
})

test('two forks may both carry the event, but only one copy can be final', async () => {
  await prisma.chainEvent.create({ data: { ...base, blockHash: '0xb1', status: 'final' } })
  await prisma.chainEvent.create({ data: { ...base, blockHash: '0xb2', status: 'seen' } })
  await expect(run(prisma.chainEvent.updateMany({ where: { network, blockHash: '0xb2' }, data: { status: 'final' } }))).rejects.toThrow()
})

test('a final event cannot be changed or deleted', async () => {
  const row = await prisma.chainEvent.create({ data: { ...base, blockHash: '0xb1', status: 'final' } })
  await expect(run(prisma.chainEvent.update({ where: { id: row.id }, data: { status: 'reverted_by_reorg' } }))).rejects.toThrow(
    /is final/,
  )
  await expect(run(prisma.chainEvent.delete({ where: { id: row.id } }))).rejects.toThrow(/is final/)
})

test('a row that is not final can be deleted; the table cannot be truncated', async () => {
  const row = await prisma.chainEvent.create({ data: { ...base, blockHash: '0xdel', status: 'seen' } })
  await prisma.chainEvent.delete({ where: { id: row.id } })
  expect(await prisma.chainEvent.count({ where: { id: row.id } })).toBe(0)
  // The ledger's foreign key now refuses a plain TRUNCATE first; CASCADE reaches the triggers.
  await expect(run(prisma.$executeRawUnsafe('TRUNCATE chain_event'))).rejects.toThrow()
  await expect(run(prisma.$executeRawUnsafe('TRUNCATE chain_event CASCADE'))).rejects.toThrow(/cannot be truncated|append-only/)
  const [own] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = 'chain_event'::regclass AND tgname = 'chain_event_no_truncate'`,
  )
  expect(Number(own!.n)).toBe(1)
})

// numeric(78,0) silently rounds a fraction ('1.5' becomes 2), so fractions are stopped earlier:
// amounts are written only from bigint (`toDbUnits`).
test('amounts are non-negative and statuses are known', async () => {
  await expect(run(prisma.chainEvent.create({ data: { ...base, blockHash: '0xneg', status: 'seen', amount: '-1' } }))).rejects.toThrow()
  await expect(run(prisma.chainEvent.create({ data: { ...base, blockHash: '0xb3', status: 'maybe' } }))).rejects.toThrow()
})
