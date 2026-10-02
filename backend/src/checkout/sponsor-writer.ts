import {
  createPublicClient,
  defineChain,
  fallback,
  http,
  keccak256,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import { ChainUnavailableError } from '../chains/adapter'
import type { EvmNetwork } from '../chains/networks'

/**
 * The sponsor key's only abilities (ADR 0005): pay for a payer's createMandateWithSig on Polygon,
 * or send a payer a little native coin on BNB. Not the keeper, not a treasury: a separate hot
 * wallet with a small balance. The key never leaves this module and is never logged.
 */

export type Call = { to: Address; data: Hex; value: bigint }
export type Fees = { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }

export type SponsorWriter = {
  address: Address
  pendingNonce(): Promise<number>
  nativeBalance(): Promise<bigint>
  /** eth_call from the sponsor: the free dry run before anything is signed. Throws on revert. */
  simulate(c: Call): Promise<void>
  estimate(c: Call): Promise<bigint>
  fees(): Promise<Fees>
  sign(c: Call, nonce: number, gas: bigint, fees: Fees): Promise<{ raw: Hex; hash: Hex }>
  broadcast(raw: Hex): Promise<void>
  /** null only when the node definitely has no receipt. */
  receipt(hash: Hex): Promise<{ status: 'success' | 'reverted'; gasUsed: bigint; effectiveGasPrice: bigint; logs: { address: Address; topics: Hex[]; data: Hex }[] } | null>
  known(hash: Hex): Promise<boolean>
}

export function createSponsorWriter(network: EvmNetwork, privateKey: Hex, client?: PublicClient): SponsorWriter {
  const account = privateKeyToAccount(privateKey)
  const chain = defineChain({
    id: network.chainId,
    name: network.id,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [...network.rpcUrls] } },
  })
  const rpc = client ?? createPublicClient({ chain, cacheTime: 0, transport: fallback(network.rpcUrls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) })

  return {
    address: account.address,
    pendingNonce: () => rpc.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    nativeBalance: () => rpc.getBalance({ address: account.address }),
    async simulate(c) {
      await rpc.call({ account: account.address, to: c.to, data: c.data, value: c.value })
    },
    estimate: (c) => rpc.estimateGas({ account: account.address, to: c.to, data: c.data, value: c.value }),
    async fees() {
      const block = await rpc.getBlock({ blockTag: 'latest' })
      const base = block.baseFeePerGas ?? 0n
      let tip = await rpc.estimateMaxPriorityFeePerGas().catch(() => 0n)
      const floor = network.minPriorityFeeWei ?? 0n
      if (tip < floor) tip = floor
      return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip }
    },
    async sign(c, nonce, gas, fees) {
      const raw = await account.signTransaction({
        type: 'eip1559',
        chainId: network.chainId,
        to: c.to,
        data: c.data,
        value: c.value,
        nonce,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
      })
      return { raw, hash: keccak256(raw) }
    },
    async broadcast(raw) {
      try {
        await rpc.sendRawTransaction({ serializedTransaction: raw })
      } catch (error) {
        const text = error instanceof Error ? error.message.toLowerCase() : ''
        if (text.includes('already known') || text.includes('nonce too low') || text.includes('known transaction')) return
        throw new ChainUnavailableError(`${network.id}: broadcast failed`, { cause: error })
      }
    },
    async receipt(hash) {
      try {
        const r = await rpc.getTransactionReceipt({ hash })
        return { status: r.status, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, logs: r.logs.map((l) => ({ address: l.address, topics: l.topics as Hex[], data: l.data })) }
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null
        throw new ChainUnavailableError(`${network.id}: receipt read failed`, { cause: error })
      }
    },
    async known(hash) {
      try {
        await rpc.getTransaction({ hash })
        return true
      } catch (error) {
        if (error instanceof TransactionNotFoundError) return false
        throw new ChainUnavailableError(`${network.id}: transaction read failed`, { cause: error })
      }
    },
  }
}
