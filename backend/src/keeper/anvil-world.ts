// Test-only: a whole deployment wired to a throwaway anvil (API, worker steps, keeper), shared by
// the keeper and payout tests. AGENTS.md §1 end to end, compressed in time.
import { expect } from 'bun:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { toHex, type Abi, type Address, type Hex } from 'viem'
import { generatePrivateKey, mnemonicToAccount, privateKeyToAccount } from 'viem/accounts'

import { createApp } from '../app'
import { createSecrets } from '../api/secrets'
import { signedRequest } from '../api/test-client'
import { createMandateProcessor } from '../billing/mandates'
import { createSettlement, stubAml } from '../billing/settlement'
import { artifact } from '../chains/evm/anvil-harness'
import { deployFixture, ONE, type Fixture } from '../chains/evm/anvil-fixture'
import { createEvmAdapter } from '../chains/evm/evm-adapter'
import { validateNetwork, type NetworkId } from '../chains/networks'
import { createConfirmationService } from '../confirmations/service'
import type { DbClient } from '../db'
import { accounts as ledgerAccounts, assetOf } from '../ledger/accounts'
import { createLedger } from '../ledger/ledger'
import { createMerchant } from '../merchants/merchants'
import { createChainWriter, type ChainWriter } from './chain-writer'
import { createWebhookDispatcher } from '../webhooks/delivery'
import { createKeeper } from './keeper'

export const DAY = 86_400
const secrets = createSecrets(randomBytes(32).toString('base64'))
/** Anvil's public development mnemonic, index 5: our payout address in these tests. */
export const payoutAccount = mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: 5 })
export const payoutKey = () => toHex(payoutAccount.getHdKey().privateKey!) as Hex

/** `networkId` renames the network so its ledger accounts never meet another test file's. */
export async function deployWorld(prisma: DbClient, networkId: string = 'bsc-testnet') {
  const raw = await deployFixture('bsc-testnet')
  const f: Fixture = { ...raw, network: validateNetwork({ ...raw.network, id: networkId as NetworkId, payouts: [payoutAccount.address] }) }
  await f.node.testClient.setBalance({ address: payoutAccount.address, value: 10n ** 18n })
  const mandatesAbi: Abi = (await artifact('LoplyMandates.sol', 'LoplyMandates')).abi
  const tokenAbi: Abi = (await artifact('Tokens.sol', 'MockToken')).abi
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
    const app = createApp({ prisma, merchantApi: { prisma, secrets, networks: [network], chains, checkoutBaseUrl: 'https://pay.test/m/', testnet: true, rateLimits: { createsPerMinute: 1000 } } })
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
      await tx(f.mandates, mandatesAbi, 'createMandate', [f.token, BigInt(row.expectedPrice!.toFixed(0)), BigInt(row.expectedCap!.toFixed(0)), row.expectedPeriod, row.expectedMaxCycles, expiry, row.checkoutRef])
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
    const webhooks = createWebhookDispatcher({ prisma, secrets, allowPrivate: true, log: () => {} })
    const deliverWebhooks = () => webhooks.deliverDue(500)
    return { app, call, plan, ledger, keeper, writer, worker, seen, subscribe, keep, charges, events, available, nonce, deliverWebhooks, merchant: m, network }
  }

  return { f, mandatesAbi, tokenAbi, keeperKey, chainNow, warp, finalize, world }
}
