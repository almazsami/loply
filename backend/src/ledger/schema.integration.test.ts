import { afterAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { Client } from 'pg'

import { createPrisma } from '../db'

// Guards the database enforces on its own (ledger-and-aml-spec §5), so a bug in the ledger code
// cannot create, lose or rewrite money.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

// Prisma queries are lazy thenables; bun's `rejects` needs a real promise.
const run = <T>(query: PromiseLike<T>) => Promise.resolve().then(() => query)

// The ledger is append-only, so tests never clean up: each one works in its own asset.
function asset() {
  return `test:${randomUUID().slice(0, 8)}`
}

async function account(assetId: string, name: string, normalSide: 'D' | 'C') {
  return prisma.ledgerAccount.create({ data: { code: `${assetId}:${name}`, asset: assetId, normalSide } })
}

type Line = { accountId: bigint; side: 'D' | 'C'; amount: string }

function post(assetId: string, lines: Line[], extra: { chainEventId?: bigint; txAsset?: string } = {}) {
  return prisma.$transaction(async (tx) => {
    const t = await tx.ledgerTransaction.create({
      data: {
        idempotencyKey: randomUUID(),
        kind: 'test',
        asset: extra.txAsset ?? assetId,
        chainEventId: extra.chainEventId,
        details: {},
      },
    })
    for (const line of lines) await tx.ledgerEntry.create({ data: { transactionId: t.id, ...line } })
    return t
  })
}

async function pair(assetId: string) {
  const incoming = await account(assetId, 'incoming', 'D')
  const merchant = await account(assetId, 'merchant', 'C')
  return { incoming, merchant }
}

test('a balanced transaction is stored', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  await post(a, [
    { accountId: incoming.id, side: 'D', amount: '4120000' },
    { accountId: merchant.id, side: 'C', amount: '4120000' },
  ])
  expect(await prisma.ledgerEntry.count({ where: { account: { asset: a } } })).toBe(2)
})

test('an unbalanced, one-sided or empty transaction is rejected at commit', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  await expect(
    run(post(a, [
      { accountId: incoming.id, side: 'D', amount: '4120000' },
      { accountId: merchant.id, side: 'C', amount: '4000000' },
    ])),
  ).rejects.toThrow(/unbalanced/)
  await expect(run(post(a, [{ accountId: incoming.id, side: 'D', amount: '1' }]))).rejects.toThrow(/unbalanced/)
  await expect(run(post(a, []))).rejects.toThrow(/unbalanced/)
  expect(await prisma.ledgerTransaction.count({ where: { asset: a } })).toBe(0)
})

test('an entry of another asset cannot join a transaction', async () => {
  const a = asset()
  const b = asset()
  const { incoming } = await pair(a)
  const other = await account(b, 'merchant', 'C')
  await expect(
    run(post(a, [
      { accountId: incoming.id, side: 'D', amount: '5' },
      { accountId: other.id, side: 'C', amount: '5' },
    ])),
  ).rejects.toThrow(/does not match/)
})

test('entries cannot be added to a transaction after it was committed', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  const t = await post(a, [
    { accountId: incoming.id, side: 'D', amount: '5' },
    { accountId: merchant.id, side: 'C', amount: '5' },
  ])
  // A balanced pair slipped into an old record would pass the balance check; this one must not.
  await expect(
    run(prisma.$transaction(async (tx) => {
      await tx.ledgerEntry.create({ data: { transactionId: t.id, accountId: incoming.id, side: 'D', amount: '7' } })
      await tx.ledgerEntry.create({ data: { transactionId: t.id, accountId: merchant.id, side: 'C', amount: '7' } })
    })),
  ).rejects.toThrow(/is closed/)
})

test('a zero or negative amount is rejected', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  for (const amount of ['0', '-5']) {
    await expect(
      run(post(a, [
        { accountId: incoming.id, side: 'D', amount },
        { accountId: merchant.id, side: 'C', amount },
      ])),
    ).rejects.toThrow(/amount_positive/)
  }
})

test('no account may end below zero on its normal side', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  // Paying a merchant out of nothing: the liability would be negative, the asset too.
  await expect(
    run(post(a, [
      { accountId: merchant.id, side: 'D', amount: '1' },
      { accountId: incoming.id, side: 'C', amount: '1' },
    ])),
  ).rejects.toThrow(/would go negative/)
})

test('two transactions spending the same balance at once: exactly one commits', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  const reserved = await account(a, 'reserved', 'C')
  await post(a, [
    { accountId: incoming.id, side: 'D', amount: '10' },
    { accountId: merchant.id, side: 'C', amount: '10' },
  ])
  // No application lock here on purpose: this is the database's own last line of defence.
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () =>
      post(a, [
        { accountId: merchant.id, side: 'D', amount: '10' },
        { accountId: reserved.id, side: 'C', amount: '10' },
      ]),
    ),
  )
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const entries = await prisma.ledgerEntry.findMany({ where: { accountId: reserved.id } })
  expect(entries.map((e) => e.amount.toString())).toEqual(['10'])
})

test('the negative-balance check waits for a concurrent spender instead of missing it', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  const reserved = await account(a, 'reserved', 'C')
  await post(a, [
    { accountId: incoming.id, side: 'D', amount: '10' },
    { accountId: merchant.id, side: 'C', amount: '10' },
  ])
  // Two raw connections make the race deterministic: A runs its commit-time checks now and stays
  // open; B then runs its checks while A has not committed.
  const spend = async (c: Client) => {
    await c.query('BEGIN')
    const t = await c.query(
      `INSERT INTO ledger_transaction (idempotency_key, kind, asset, details) VALUES ($1, 'test', $2, '{}') RETURNING id`,
      [randomUUID(), a],
    )
    const id = t.rows[0].id
    await c.query(`INSERT INTO ledger_entry (transaction_id, account_id, side, amount) VALUES ($1, $2, 'D', 10), ($1, $3, 'C', 10)`, [
      id,
      merchant.id.toString(),
      reserved.id.toString(),
    ])
    await c.query('SET CONSTRAINTS ALL IMMEDIATE')
  }
  const first = new Client({ connectionString: Bun.env.DATABASE_URL })
  const second = new Client({ connectionString: Bun.env.DATABASE_URL })
  await first.connect()
  await second.connect()
  try {
    await spend(first)
    const late = spend(second).then(
      () => 'passed',
      (e: Error) => e.message,
    )
    // Without the row lock B would see a balance of 10 and pass; with it, B waits for A.
    await Bun.sleep(300)
    await first.query('COMMIT')
    expect(await late).toMatch(/would go negative/)
  } finally {
    await second.query('ROLLBACK').catch(() => {})
    await first.end()
    await second.end()
  }
})

test('ledger rows cannot be updated, deleted or truncated', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  const t = await post(a, [
    { accountId: incoming.id, side: 'D', amount: '5' },
    { accountId: merchant.id, side: 'C', amount: '5' },
  ])
  const entry = await prisma.ledgerEntry.findFirstOrThrow({ where: { transactionId: t.id } })
  await expect(run(prisma.ledgerEntry.update({ where: { id: entry.id }, data: { amount: '50' } }))).rejects.toThrow(/append-only/)
  await expect(run(prisma.ledgerEntry.delete({ where: { id: entry.id } }))).rejects.toThrow(/append-only/)
  await expect(run(prisma.ledgerTransaction.update({ where: { id: t.id }, data: { kind: 'x' } }))).rejects.toThrow(/append-only/)
  await expect(run(prisma.ledgerTransaction.delete({ where: { id: t.id } }))).rejects.toThrow(/append-only/)
  await expect(run(prisma.ledgerAccount.update({ where: { id: merchant.id }, data: { normalSide: 'D' } }))).rejects.toThrow(/append-only/)
  await expect(run(prisma.ledgerAccount.delete({ where: { id: merchant.id } }))).rejects.toThrow(/append-only/)
  for (const table of ['ledger_entry', 'ledger_transaction', 'ledger_account']) {
    await expect(run(prisma.$executeRawUnsafe(`TRUNCATE ${table} CASCADE`))).rejects.toThrow(/append-only/)
    // CASCADE would let one table's trigger cover another: each table must refuse on its own.
    const [own] = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM pg_trigger WHERE tgrelid = '${table}'::regclass AND tgname = '${table}_no_truncate'`,
    )
    expect(Number(own!.n)).toBe(1)
  }
})

test('the same idempotency key is stored once', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  const key = randomUUID()
  const once = () =>
    prisma.$transaction(async (tx) => {
      const t = await tx.ledgerTransaction.create({ data: { idempotencyKey: key, kind: 'test', asset: a, details: {} } })
      await tx.ledgerEntry.create({ data: { transactionId: t.id, accountId: incoming.id, side: 'D', amount: '5' } })
      await tx.ledgerEntry.create({ data: { transactionId: t.id, accountId: merchant.id, side: 'C', amount: '5' } })
    })
  await once()
  await expect(run(once())).rejects.toThrow()
  expect(await prisma.ledgerTransaction.count({ where: { idempotencyKey: key } })).toBe(1)
})

test('only a final chain event can be a source of money', async () => {
  const a = asset()
  const { incoming, merchant } = await pair(a)
  const lines: Line[] = [
    { accountId: incoming.id, side: 'D', amount: '5' },
    { accountId: merchant.id, side: 'C', amount: '5' },
  ]
  const event = (status: string) =>
    prisma.chainEvent.create({
      data: {
        network: 'ledger-schema-test',
        eventId: `0x${randomUUID().replaceAll('-', '')}:0`,
        blockHash: '0xb1',
        blockNumber: 1n,
        txHash: '0xabc',
        kind: 'charged',
        status,
        amount: '5',
        payload: {},
      },
    })
  const seen = await event('seen')
  await expect(run(post(a, lines, { chainEventId: seen.id }))).rejects.toThrow(/only follow a final chain_event/)
  const final = await event('final')
  await post(a, lines, { chainEventId: final.id })
  // One event, one ledger transaction.
  await expect(run(post(a, lines, { chainEventId: final.id }))).rejects.toThrow()
})
