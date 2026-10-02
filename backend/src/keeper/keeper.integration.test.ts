import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { toHex, type Abi, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'

import { createApp } from '../app'
import { createSecrets } from '../api/secrets'
import { signedRequest } from '../api/test-client'
import { createMandateProcessor } from '../billing/mandates'
import { createSettlement, stubAml } from '../billing/settlement'
import { artifact } from '../chains/evm/anvil-harness'
import { deployFixture, ONE, type Fixture } from '../chains/evm/anvil-fixture'
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { createConfirmationService } from '../confirmations/service'
import { createPrisma } from '../db'
import { accounts as ledgerAccounts, assetOf } from '../ledger/accounts'
import { createLedger } from '../ledger/ledger'
import { createMerchant } from '../merchants/merchants'
import { createChainWriter, TRANSFER_GAS_RESERVE, type ChainWriter } from './chain-writer'
import { createKeeper, customerRetryMs, retryWindowMs, takeKeeperLock } from './keeper'

// The keeper against the real contract on anvil, with the real confirmation service, ledger and
// database: AGENTS.md §1 end to end, compressed in time.
const prisma = createPrisma(Bun.env.DATABASE_URL!)
const secrets = createSecrets(randomBytes(32).toString('base64'))
const DAY = 86_400
let f: Fixture
let mandatesAbi: Abi
let tokenAbi: Abi

beforeAll(async () => {
  f = await deployFixture('bsc-testnet')
  mandatesAbi = (await artifact('LoplyMandates.sol', 'LoplyMandates')).abi
  tokenAbi = (await artifact('Tokens.sol', 'MockToken')).abi
})
afterAll(async () => {
  f?.stop()
  await prisma.$disconnect()
})

const keeperKey = () => toHex(f.accounts.keeper.getHdKey().privateKey!) as Hex
// The later of chain time and wall time: activation stamps due dates with the wall clock, warps
// move only the chain.
const chainNow = async () => new Date(Math.max(Date.now(), Number((await f.node.publicClient.getBlock({ blockTag: 'latest' })).timestamp) * 1000))
const warp = async (seconds: number) => {
  await f.node.testClient.increaseTime({ seconds })
  await f.node.testClient.mine({ blocks: 1 })
}
const finalize = () => f.node.testClient.mine({ blocks: 3 })

/** Everything a deployment runs, wired to this anvil: API, worker steps and the keeper. */
async function world(opts: { writer?: (w: ChainWriter) => ChainWriter; amlFails?: boolean; maxCharges?: number | null; feeBearer?: 'customer' | 'merchant' } = {}) {
  const network = f.network
  const adapter = createEvmAdapter(network)
  const chains = new Map([[network.id, { adapter, network }]])
  const app = createApp({ prisma, merchantApi: { prisma, secrets, networks: [network], chains, checkoutBaseUrl: 'https://pay.test/m/', testnet: true } })
  const m = await createMerchant(prisma, secrets, { name: 'keeper test vpn' })
  const call = async (method: string, path: string, body?: unknown) =>
    (await signedRequest(app, { merchantId: m.merchantId, secret: m.apiSecret, method, path, body, idempotencyKey: method === 'POST' ? randomUUID() : undefined })).json()
  const plan = await call('POST', '/v1/plans', { name: 'VPN', amount: '4.00', period: 'monthly', max_charges: opts.maxCharges ?? null, fee_bearer: opts.feeBearer ?? 'customer' })
  const ledger = createLedger({ prisma, networks: [network], log: () => {} })
  const service = createConfirmationService({ prisma, adapter, startBlock: network.startBlock!, log: () => {} })
  const processor = createMandateProcessor({ prisma, networks: [network], checkoutBaseUrl: 'https://pay.test/m/', log: () => {} })
  const settlement = createSettlement({ prisma, networks: [network], ledger, aml: opts.amlFails ? { name: 'test', decide: async () => 'fail' } : stubAml([], true), chains, log: () => {} })
  const base = createChainWriter(network, keeperKey())
  const writer = opts.writer ? opts.writer(base) : base
  const keeper = createKeeper({ prisma, network, adapter, writer, ledger, checkoutBaseUrl: 'https://pay.test/m/', log: () => {} })

  /** One worker pass: confirmations (final), ledger, mandate events, AML and completion. */
  async function worker() {
    await finalize()
    await service.catchUp(1000, () => false)
    await ledger.postFinalEvents(network.id)
    await processor.processNetwork(network.id)
    await settlement.run(network.id)
  }

  /**
   * A customer subscribes: API link, then createMandate on chain with the expected terms. Every
   * customer is a fresh wallet: tests never share a balance or an allowance.
   */
  async function subscribe(fund = 100n * ONE) {
    const md = await call('POST', '/v1/mandates', { plan_id: plan.plan_id, customer_ref: `tg_${randomUUID().slice(0, 6)}`, network: 'bsc' })
    const row = await prisma.mandate.findUniqueOrThrow({ where: { id: md.mandate_id } })
    const payer = privateKeyToAccount(generatePrivateKey())
    await f.node.testClient.setBalance({ address: payer.address, value: 10n ** 18n })
    const as = f.node.wallet(payer as never)
    const tx = (address: Address, abi: Abi, functionName: string, args: unknown[]) => f.node.send(as.writeContract({ address, abi, functionName, args } as never))
    if (fund > 0n) await tx(f.token, tokenAbi, 'mint', [payer.address, fund])
    await tx(f.token, tokenAbi, 'approve', [f.mandates, 2n ** 255n])
    const expiry = Math.floor((await chainNow()).getTime() / 1000) + 400 * DAY
    await tx(f.mandates, mandatesAbi, 'createMandate', [f.token, BigInt(row.expectedPrice.toFixed(0)), BigInt(row.expectedCap.toFixed(0)), row.expectedPeriod, row.expectedMaxCycles, expiry, row.checkoutRef])
    await worker()
    const bound = await prisma.mandate.findUniqueOrThrow({ where: { id: md.mandate_id } })
    expect(bound.status).toBe('active')
    return {
      ...bound,
      mint: (amount: bigint) => tx(f.token, tokenAbi, 'mint', [payer.address, amount]),
      updateCap: (cap: bigint) => tx(f.mandates, mandatesAbi, 'updateCap', [BigInt(bound.chainMandateId!.toFixed(0)), cap]),
    }
  }

  /** Keeper ticks until nothing is in flight. */
  async function keep(now?: Date) {
    const at = now ?? (await chainNow())
    let last
    for (let i = 0; i < 5; i++) {
      last = await keeper.tick(at)
      if (!('inFlight' in last)) {
        const again = await keeper.tick(at)
        if (!('inFlight' in again)) return again
      }
    }
    return last
  }

  const charges = (mandateId: string) => prisma.charge.findMany({ where: { mandateId }, orderBy: { cycle: 'asc' }, include: { attempts: { orderBy: { id: 'asc' } } } })
  const events = async () => (await prisma.webhookEvent.findMany({ where: { merchantId: m.merchantId }, orderBy: { id: 'asc' } })).map((e) => e.type)
  const asset = assetOf(network, f.token)
  const available = () => ledger.balance(ledgerAccounts.available(m.merchantId, asset).code)
  const nonce = () => f.node.publicClient.getTransactionCount({ address: f.accounts.keeper.address })
  /** The display-only pass: what the head shows, before finality. */
  const seen = () => service.runOnce({ final: false })
  return { app, call, plan, ledger, keeper, writer, worker, seen, subscribe, keep, charges, events, available, nonce, merchant: m, network }
}

describe('the keeper on a real contract', () => {
  test('three periods: charged on schedule, after AML, one webhook each, never early', async () => {
    const w = await world()
    const md = await w.subscribe()
    await w.keep()
    await w.worker()
    let [c0] = await w.charges(md.id)
    expect(c0).toMatchObject({ cycle: 0, status: 'completed' })
    // Intent before the transaction; gas limit = estimate + reserve, not a multiple.
    const attempt = c0!.attempts.at(-1)!
    const intent = await prisma.chargeIntent.findUniqueOrThrow({ where: { id: attempt.chargeIntentId! } })
    expect(intent.createdAt.getTime()).toBeLessThanOrEqual(attempt.sentAt!.getTime())
    const spent = await prisma.gasSpend.findUniqueOrThrow({ where: { txHash: attempt.txHash! } })
    const headroom = BigInt(attempt.gasLimit!.toFixed(0)) - BigInt(spent.gasUsed.toFixed(0))
    expect(headroom).toBeGreaterThanOrEqual(TRANSFER_GAS_RESERVE)
    expect(await w.available()).toBe(4n * ONE)

    // Not before the next due date.
    const sentBefore = await w.nonce()
    await warp(20 * DAY)
    await w.keep()
    expect(await w.nonce()).toBe(sentBefore)
    expect(await w.charges(md.id)).toHaveLength(1)

    for (const cycle of [1, 2]) {
      const due = (await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).nextChargeAt!
      const now = await chainNow()
      await warp(Math.ceil((due.getTime() - now.getTime()) / 1000) + 60)
      await w.keep()
      await w.worker()
      expect((await w.charges(md.id))[cycle]).toMatchObject({ cycle, status: 'completed' })
    }
    expect(await w.available()).toBe(12n * ONE)
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).chargesDone).toBe(3)
    expect(await w.events()).toEqual(['mandate.activated', 'charge.completed', 'charge.completed', 'charge.completed'])
    // Ten more worker and keeper runs: nothing new anywhere.
    const n = await w.nonce()
    for (let i = 0; i < 10; i++) {
      await w.keep()
      await w.worker()
    }
    expect(await w.nonce()).toBe(n)
    expect(await w.events()).toHaveLength(4)
    expect(await prisma.ledgerTransaction.count({ where: { kind: 'charge', chargeIntent: { merchantId: w.merchant.merchantId } } })).toBe(3)
    ;[c0] = await w.charges(md.id)
    expect(c0!.attempts.filter((a) => a.status === 'mined')).toHaveLength(1)
  })

  test('no money: nothing is sent; retried every 6 h for 5 days, then overdue; a manual retry recovers', async () => {
    const w = await world()
    const md = await w.subscribe(0n)
    const n = await w.nonce()
    let now = await chainNow()
    await w.keep(now)
    expect(await w.nonce()).toBe(n) // the free check stopped it: no gas burnt
    let [c] = await w.charges(md.id)
    expect(c).toMatchObject({ status: 'failed', failures: 1, lastReason: 'InsufficientBalance' })
    expect(c!.nextAttemptAt!.getTime() - now.getTime()).toBe(customerRetryMs)
    // Not before the retry time.
    await w.keep(new Date(now.getTime() + customerRetryMs - 1000))
    expect((await w.charges(md.id))[0]!.failures).toBe(1)
    while ((await w.charges(md.id))[0]!.status === 'failed') {
      now = new Date((await w.charges(md.id))[0]!.nextAttemptAt!.getTime())
      await w.keep(now)
    }
    ;[c] = await w.charges(md.id)
    expect(c!.status).toBe('overdue')
    expect(now.getTime() - c!.firstFailedAt!.getTime()).toBeGreaterThanOrEqual(retryWindowMs)
    expect(await w.nonce()).toBe(n)
    await w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('overdue')
    expect(await w.events()).toEqual(['mandate.activated', 'charge.failed', 'charge.overdue'])

    // The customer tops up; the merchant retries by hand.
    await md.mint(10n * ONE)
    const retried = await w.call('POST', `/v1/charges/${c!.id}/retry`)
    expect(retried.status).toBe('failed')
    await w.keep(now)
    await w.worker()
    expect((await w.charges(md.id))[0]!.status).toBe('completed')
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('active')
    expect((await w.events()).at(-1)).toBe('charge.completed')
  })

  test('crash after signing, before broadcast: the same bytes go out once, one charge', async () => {
    let fail = true
    const w = await world({
      writer: (base) => ({
        ...base,
        broadcast: async (raw) => {
          if (fail) {
            fail = false
            throw new Error('network down')
          }
          return base.broadcast(raw)
        },
      }),
    })
    const md = await w.subscribe()
    const now = await chainNow()
    expect(await w.keeper.tick(now)).toMatchObject({ attempted: 'sent' })
    const [c] = await w.charges(md.id)
    expect(c!.attempts.at(-1)!.status).toBe('signed')
    await w.keep(now)
    await w.worker()
    const [after] = await w.charges(md.id)
    expect(after!.status).toBe('completed')
    expect(after!.attempts).toHaveLength(1)
    expect(after!.attempts[0]!.txHash).toBe(c!.attempts[0]!.txHash)
    expect(await prisma.chainEvent.count({ where: { network: w.network.id, kind: 'charged', mandateId: md.chainMandateId! } })).toBe(1)
  })

  test('crash between the intent and the signature: abandoned, retried with a new intent, one charge', async () => {
    let fail = true
    const w = await world({
      writer: (base) => ({
        ...base,
        sign: async (...args) => {
          if (fail) {
            fail = false
            throw new Error('process killed')
          }
          return base.sign(...args)
        },
      }),
    })
    const md = await w.subscribe()
    const now = await chainNow()
    await expect(w.keeper.tick(now)).rejects.toThrow('process killed')
    expect((await w.charges(md.id))[0]!.attempts[0]!.status).toBe('preparing')
    await w.keep(now)
    await w.worker()
    const [c] = await w.charges(md.id)
    expect(c!.attempts.map((a) => a.status)).toEqual(['abandoned', 'mined'])
    expect(c!.status).toBe('completed')
    expect(await prisma.chainEvent.count({ where: { network: w.network.id, kind: 'charged', mandateId: md.chainMandateId! } })).toBe(1)
  })

  test('a node loses the receipt of a charge that went through: never a second charge', async () => {
    const w = await world({ writer: (base) => ({ ...base, receipt: async () => null }) })
    const md = await w.subscribe()
    const t0 = await chainNow()
    expect(await w.keeper.tick(t0)).toMatchObject({ attempted: 'sent' })
    await w.seen() // the confirmation service sees the Charged event at the head
    // Eleven minutes on, the nonce is used and still no receipt: the keeper must call it dropped...
    const later = new Date(t0.getTime() + 11 * 60_000)
    expect(await w.keeper.tick(later)).not.toHaveProperty('inFlight')
    expect((await w.charges(md.id))[0]!.attempts[0]!.status).toBe('dropped')
    // ...and yet, when the retry comes, it finds its own chargeRef on chain and sends nothing.
    const n = await w.nonce()
    await w.keep(new Date(later.getTime() + 6 * 60_000))
    expect(await w.nonce()).toBe(n)
    expect((await w.charges(md.id))[0]!.status).toBe('confirming')
    await w.worker()
    expect((await w.charges(md.id))[0]!.status).toBe('completed')
    expect(await prisma.chainEvent.count({ where: { network: w.network.id, kind: 'charged', mandateId: md.chainMandateId!, status: 'final' } })).toBe(1)
    expect(await w.available()).toBe(4n * ONE)
  })

  test('the customer lowers the cap: to the price, we give up our fees; below the price, no charge', async () => {
    const w = await world()
    const md = await w.subscribe()
    await md.updateCap(4n * ONE)
    await w.keep()
    await w.worker()
    const [c] = await w.charges(md.id)
    expect(c!.status).toBe('completed')
    const intent = await prisma.chargeIntent.findUniqueOrThrow({ where: { id: c!.attempts.at(-1)!.chargeIntentId! } })
    expect([intent.amount, intent.merchantCredit, intent.commission, intent.transactionFee].map((d) => d.toFixed(0))).toEqual(['4000000', '4000000', '0', '0'])
    const view = await w.call('GET', `/v1/charges/${c!.id}`)
    expect(view).toMatchObject({ amount_charged: '4.00', merchant_amount: '4.00', commission: '0.00', transaction_fee: '0.00' })

    const other = await w.subscribe()
    await other.updateCap(3_990_000n)
    const n = await w.nonce()
    await w.keep()
    expect(await w.nonce()).toBe(n)
    expect((await w.charges(other.id))[0]).toMatchObject({ status: 'overdue', lastReason: 'cap_below_price' })
  })

  test('a charge nobody ordered stops the keeper until a person clears it', async () => {
    const w = await world()
    const md = await w.subscribe()
    // Someone with the keeper key charges outside the schedule (mandate-contract-spec §6a rule 6).
    await f.node.send(f.charge(BigInt(md.chainMandateId!.toFixed(0)), 1n * ONE, `0x${randomBytes(32).toString('hex')}` as Hex))
    await w.worker()
    const n = await w.nonce()
    expect(await w.keeper.tick(await chainNow())).toEqual({ halted: 'charge_unmatched' })
    expect(await w.nonce()).toBe(n)
    const incident = await prisma.ledgerIncident.findFirstOrThrow({ where: { network: w.network.id, kind: 'charge_unmatched' }, orderBy: { id: 'desc' } })
    await prisma.keeperHaltClear.create({ data: { network: w.network.id, clearedUpTo: incident.id, clearedBy: 'test', reason: 'reviewed' } })
    expect(await w.keeper.tick(await chainNow())).not.toHaveProperty('halted')
  })

  test('a mandate cancelled by the merchant is not charged; a halted network sends nothing', async () => {
    const w = await world()
    const md = await w.subscribe()
    await w.keeper.schedule(await chainNow())
    await w.call('DELETE', `/v1/mandates/${md.id}`)
    const n = await w.nonce()
    await w.keep()
    expect(await w.nonce()).toBe(n)
    expect((await w.charges(md.id))[0]).toMatchObject({ status: 'cancelled', lastReason: 'mandate_cancelled' })

    const live = await w.subscribe()
    await prisma.chainHalt.create({ data: { network: w.network.id, reason: 'test', details: {} } })
    try {
      expect(await w.keeper.tick(await chainNow())).toEqual({ halted: 'chain_halt' })
      expect(await w.charges(live.id)).toHaveLength(0)
    } finally {
      await prisma.chainHalt.delete({ where: { network: w.network.id } })
    }
  })

  test('AML fails: blocked, money on hold, charge.blocked and no charge.completed', async () => {
    const w = await world({ amlFails: true })
    const md = await w.subscribe()
    await w.keep()
    await w.worker()
    expect((await w.charges(md.id))[0]!.status).toBe('blocked')
    expect(await w.available()).toBe(0n)
    expect(await w.events()).toEqual(['mandate.activated', 'charge.blocked'])
  })

  test('the plan ends after max_charges: exhausted, one mandate.exhausted', async () => {
    const w = await world({ maxCharges: 1 })
    const md = await w.subscribe()
    await w.keep()
    await w.worker()
    expect((await prisma.mandate.findUniqueOrThrow({ where: { id: md.id } })).status).toBe('exhausted')
    await warp(40 * DAY)
    await w.keep()
    expect(await w.charges(md.id)).toHaveLength(1)
    expect(await w.events()).toEqual(['mandate.activated', 'charge.completed', 'mandate.exhausted'])
  })

  test('one keeper per network', async () => {
    const first = await takeKeeperLock(Bun.env.DATABASE_URL!, 'lock-test')
    const second = await takeKeeperLock(Bun.env.DATABASE_URL!, 'lock-test')
    expect(first).not.toBeNull()
    expect(second).toBeNull()
    await first!.release()
    const third = await takeKeeperLock(Bun.env.DATABASE_URL!, 'lock-test')
    expect(third).not.toBeNull()
    await third!.release()
  })
})
