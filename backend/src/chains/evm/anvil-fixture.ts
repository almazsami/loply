// Test-only: LoplyMandates and a mock token deployed on a throwaway anvil, plus the calls tests make.
import type { Abi, Address, Hex } from 'viem'

import { loadNetworks, validateNetwork, type EvmNetwork, type NetworkId } from '../networks'
import { accounts, artifact, startAnvil } from './anvil-harness'

export const ONE = 1_000_000n // 1 token with 6 decimals
export const PRICE = 4n * ONE
export const CAP = 8n * ONE
export const DAY = 86_400

const chainIds: Record<'polygon-amoy' | 'bsc-testnet', number> = { 'polygon-amoy': 80002, 'bsc-testnet': 97 }

export async function deployFixture(id: 'polygon-amoy' | 'bsc-testnet' = 'polygon-amoy') {
  const node = await startAnvil(chainIds[id]) // pretend to be a real testnet, so its catalog entry is used
  const m = await artifact('LoplyMandates.sol', 'LoplyMandates')
  const t = await artifact('Tokens.sol', 'MockToken')
  const { admin, keeper, guardian, treasury, payer } = accounts
  const startBlock = await node.publicClient.getBlockNumber({ cacheTime: 0 })
  const mandates = await node.deploy(m.abi, m.bytecode, [admin.address, keeper.address, guardian.address, treasury.address])
  const token = await node.deploy(t.abi, t.bytecode, [6])

  const write = (from: keyof typeof accounts, address: Address, abi: Abi, functionName: string, args: unknown[]) =>
    node.wallet(accounts[from]).writeContract({ address, abi, functionName, args })
  const onMandates = (from: keyof typeof accounts, fn: string, args: unknown[]) => write(from, mandates, m.abi, fn, args)
  const onToken = (from: keyof typeof accounts, fn: string, args: unknown[]) => write(from, token, t.abi, fn, args)

  await node.send(onMandates('admin', 'setTokenAllowed', [token, true]))
  const [base] = loadNetworks({ LOPLY_NETWORKS: id, [`RPC_URLS_${id.toUpperCase().replace('-', '_')}`]: node.url })
  const network: EvmNetwork = validateNetwork({
    ...base!,
    mandates,
    startBlock,
    treasuries: [treasury.address],
    tokens: { USDT: { address: token, decimals: 6 } },
  })

  const ref = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex

  return {
    node,
    network,
    networkId: id as NetworkId,
    mandates,
    token,
    accounts,
    onMandates,
    onToken,
    ref,
    async now() {
      return Number((await node.publicClient.getBlock()).timestamp)
    },
    /** Mints to the payer, approves the contract and creates a mandate; returns its id. */
    async createFundedMandate() {
      await node.send(onToken('payer', 'mint', [payer.address, 100n * ONE]))
      await node.send(onToken('payer', 'approve', [mandates, 2n ** 255n]))
      const expiry = (await this.now()) + 365 * DAY
      await node.send(onMandates('payer', 'createMandate', [token, PRICE, CAP, 25 * DAY, 0, expiry, ref(0)]))
      return (await node.publicClient.readContract({ address: mandates, abi: m.abi, functionName: 'mandateCount' })) as bigint
    },
    charge(id: bigint, amount: bigint, chargeRef = ref(1)) {
      return onMandates('keeper', 'charge', [id, amount, chargeRef])
    },
    chargeBatch(ids: bigint[], amounts: bigint[], refs: Hex[]) {
      return onMandates('keeper', 'chargeBatch', [ids, amounts, refs])
    },
    /** Tokens sent straight to the treasury, not through a mandate. */
    strayTransfer(amount: bigint) {
      return onToken('payer', 'transfer', [treasury.address, amount])
    },
    /** Tokens leaving the treasury, e.g. a sweep to the payout address. */
    treasuryTransfer(to: Address, amount: bigint) {
      return onToken('treasury', 'transfer', [to, amount])
    },
    stop: () => node.stop(),
  }
}

export type Fixture = Awaited<ReturnType<typeof deployFixture>>
