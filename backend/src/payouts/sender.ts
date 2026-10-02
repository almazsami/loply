import { createPublicClient, defineChain, encodeFunctionData, fallback, getAddress, http, keccak256, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { createLedger, payoutData } from '../ledger/ledger'
import { recordEvent } from '../webhooks/outbox'

/**
 * Sends one requested payout from our payout address (api-spec §3.4) on an operator's command.
 * Same rules as the keeper: the signed transfer is stored before it is broadcast, a repeat sends
 * the same bytes, and the ledger books it only from the final Transfer (ledger.payoutOutflow). A
 * reverted transfer releases the reservation and tells the merchant `payout.failed`.
 */

const erc20 = [
  { type: 'function', name: 'transfer', stateMutability: 'nonpayable', inputs: [{ name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const

/** A token transfer is simple and has no reserve rule; this covers estimate drift between blocks. */
const transferGasHeadroom = 20_000n

export class PayoutError extends Error {
  override name = 'PayoutError'
}

export function createPayoutSender(opts: { prisma: DbClient; network: EvmNetwork; privateKey: Hex; client?: PublicClient; minPriorityFeeWei?: bigint }) {
  const { prisma, network } = opts
  const account = privateKeyToAccount(opts.privateKey)
  if (!network.payouts.some((p) => getAddress(p) === account.address)) throw new PayoutError(`${network.id}: this key is not our payout address`)
  const chain = defineChain({ id: network.chainId, name: network.id, nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 }, rpcUrls: { default: { http: [...network.rpcUrls] } } })
  const rpc = opts.client ?? createPublicClient({ chain, transport: fallback(network.rpcUrls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) })
  const ledger = createLedger({ prisma, networks: [network], log: () => {} })
  const decimals = (tokenAddress: string) => Object.values(network.tokens).find((t) => t?.address.toLowerCase() === tokenAddress)?.decimals ?? 0

  async function broadcast(raw: Hex) {
    try {
      await rpc.sendRawTransaction({ serializedTransaction: raw })
    } catch (error) {
      const text = error instanceof Error ? error.message.toLowerCase() : ''
      if (!(text.includes('already known') || text.includes('nonce too low') || text.includes('known transaction'))) throw error
    }
  }

  /**
   * Ends a payout that will not complete. The status changes first, so the payout can never be sent
   * after its money was released; then the reservation goes back to available (idempotent: a crash
   * in between is finished by running the same command again).
   */
  async function fail(id: string, reason: string, from: 'requested' | 'sent') {
    const p = await prisma.payout.findUniqueOrThrow({ where: { id } })
    if (p.status === from) {
      await prisma.$transaction(async (tx) => {
        // A never-signed request is `rejected`; a transfer that reverted on chain is `failed`.
        const ended = await tx.payout.update({ where: { id, status: from }, data: { status: from === 'requested' ? 'rejected' : 'failed', reason } })
        await recordEvent(tx, { merchantId: p.merchantId, type: 'payout.failed', dedupKey: `payout.failed:${id}`, data: payoutData(ended, decimals(p.tokenAddress), network.chain) })
      })
    }
    await ledger.cancelPayout(p.merchantId, p.id)
  }

  /** Signs (once) and sends a requested payout, then waits up to `waitMs` for its receipt. */
  async function send(id: string, waitMs = 120_000) {
    if (await prisma.chainHalt.findUnique({ where: { network: network.id } })) throw new PayoutError(`${network.id} is halted: no payouts until a person clears it`)
    let p = await prisma.payout.findUnique({ where: { id } })
    if (!p || p.network !== network.id) throw new PayoutError(`no payout ${id} on ${network.id}`)
    if (p.status === 'requested') {
      const token = getAddress(p.tokenAddress)
      const amount = BigInt(p.amount.toFixed(0))
      const have = await rpc.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [account.address] })
      if (have < amount) throw new PayoutError('the payout address holds less than this payout: plan and send a sweep first (bun run ledger plan-sweep)')
      const data = encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [getAddress(p.address), amount] })
      const gas = (await rpc.estimateGas({ account: account.address, to: token, data })) + transferGasHeadroom
      const block = await rpc.getBlock({ blockTag: 'latest' })
      let tip = await rpc.estimateMaxPriorityFeePerGas().catch(() => 0n)
      const floor = opts.minPriorityFeeWei ?? network.minPriorityFeeWei ?? 0n
      if (tip < floor) tip = floor
      const maxFeePerGas = (block.baseFeePerGas ?? 0n) * 2n + tip
      if ((await rpc.getBalance({ address: account.address })) < gas * maxFeePerGas) throw new PayoutError('the payout address has no gas for this transfer')
      const nonce = await rpc.getTransactionCount({ address: account.address, blockTag: 'pending' })
      const raw = await account.signTransaction({ type: 'eip1559', chainId: network.chainId, to: token, data, nonce, gas, maxFeePerGas, maxPriorityFeePerGas: tip, value: 0n })
      // Stored before it leaves this machine; the database allows one in flight per address.
      p = await prisma.payout.update({ where: { id, status: 'requested' }, data: { status: 'signed', rawTx: raw, txHash: keccak256(raw), nonce, fromAddress: account.address.toLowerCase() } })
    }
    if (p.status === 'signed' || p.status === 'sent') {
      await broadcast(p.rawTx as Hex)
      if (p.status === 'signed') p = await prisma.payout.update({ where: { id }, data: { status: 'sent', sentAt: new Date() } })
    } else {
      return p
    }
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      const r = await rpc.getTransactionReceipt({ hash: p.txHash as Hex }).catch(() => null)
      if (r) {
        await prisma.gasSpend.createMany({
          data: [{ network: network.id, txHash: p.txHash!, purpose: 'payout', gasUsed: r.gasUsed.toString(), effectiveGasPrice: r.effectiveGasPrice.toString(), feeWei: (r.gasUsed * r.effectiveGasPrice).toString() }],
          skipDuplicates: true,
        })
        if (r.status === 'reverted') {
          // Only a final revert releases the money: a reorg could still bring the transfer back as a
          // success, and then the merchant would be paid twice. Until then: run the command again.
          const finalized = await rpc.getBlock({ blockTag: 'finalized' }).catch(() => null)
          if (finalized && finalized.number !== null && finalized.number >= r.blockNumber) await fail(id, 'reverted', 'sent')
          else {
            await Bun.sleep(2_000)
            continue
          }
        }
        break
      }
      await Bun.sleep(1_000)
    }
    return prisma.payout.findUniqueOrThrow({ where: { id } })
  }

  /** Withdraws a request that was never signed: the money goes back to available. */
  async function cancel(id: string) {
    const p = await prisma.payout.findUnique({ where: { id } })
    const finishing = p?.status === 'rejected' && p.reason === 'cancelled_by_operator'
    if (!p || (p.status !== 'requested' && !finishing)) throw new PayoutError(`payout ${id} is ${p?.status ?? 'unknown'}: only a requested payout can be cancelled`)
    await fail(id, 'cancelled_by_operator', 'requested')
    return prisma.payout.findUniqueOrThrow({ where: { id } })
  }

  return { send, cancel, address: account.address }
}
