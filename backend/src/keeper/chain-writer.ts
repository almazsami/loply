import {
  createPublicClient,
  decodeEventLog,
  defineChain,
  encodeFunctionData,
  fallback,
  getAddress,
  http,
  keccak256,
  type Address,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Hex,
  type PublicClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

import type { EvmNetwork } from '../chains/networks'
import { loplyMandatesEventsAbi, loplyMandatesKeeperAbi } from '../chains/evm/abi'
import { ChainUnavailableError, contractReasons, type ChargeReason } from '../chains/adapter'

/**
 * What the keeper does on chain, and nothing else: sign `chargeBatch` with the keeper key, send
 * the stored bytes, read receipts. The key never leaves this module and is never logged.
 */

/** mandate-contract-spec §5: the contract needs this much gas left before the token transfer. */
export const TRANSFER_GAS_RESERVE = 100_000n

export type ChargeTx = { mandateId: bigint; amount: bigint; chargeRef: Hex }

export type Receipt = {
  status: 'success' | 'reverted'
  blockNumber: bigint
  gasUsed: bigint
  effectiveGasPrice: bigint
  /** Our contract's outcome for this chargeRef: charged, or failed with a reason. */
  outcome: { kind: 'charged' } | { kind: 'charge_failed'; reason: ChargeReason } | null
}

export type ChainWriter = {
  address: Address
  pendingNonce(): Promise<number>
  latestNonce(): Promise<number>
  nativeBalance(): Promise<bigint>
  /** Gas estimate + TRANSFER_GAS_RESERVE (AGENTS.md, stage 3: never a multiple). */
  gasLimit(c: ChargeTx): Promise<bigint>
  /** The most one charge may cost in gas at current prices: what must be on the keeper's balance. */
  fees(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }>
  sign(c: ChargeTx, nonce: number, gas: bigint, fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<{ raw: Hex; hash: Hex }>
  /** Sends stored bytes. "Already known" and "nonce too low" are not errors here: the receipt decides. */
  broadcast(raw: Hex): Promise<void>
  /** null only when the node definitely has no receipt; any other failure throws ChainUnavailableError. */
  receipt(hash: Hex, chargeRef: Hex): Promise<Receipt | null>
  /** Whether the node knows the transaction at all (mempool or chain); throws when it cannot say. */
  known(hash: Hex): Promise<boolean>
}

export function createChainWriter(network: EvmNetwork, privateKey: Hex, client?: PublicClient): ChainWriter {
  if (!network.mandates) throw new Error(`${network.id}: no mandates contract`)
  const mandates = network.mandates
  const account = privateKeyToAccount(privateKey)
  const chain = defineChain({
    id: network.chainId,
    name: network.id,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [...network.rpcUrls] } },
  })
  const rpc = client ?? createPublicClient({ chain, transport: fallback(network.rpcUrls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) })
  const data = (c: ChargeTx) => encodeFunctionData({ abi: loplyMandatesKeeperAbi, functionName: 'chargeBatch', args: [[c.mandateId], [c.amount], [c.chargeRef]] })

  return {
    address: account.address,
    pendingNonce: () => rpc.getTransactionCount({ address: account.address, blockTag: 'pending' }),
    latestNonce: () => rpc.getTransactionCount({ address: account.address, blockTag: 'latest' }),
    nativeBalance: () => rpc.getBalance({ address: account.address }),

    async gasLimit(c) {
      const estimate = await rpc.estimateGas({ account: account.address, to: mandates, data: data(c) })
      return estimate + TRANSFER_GAS_RESERVE
    },

    async fees() {
      const block = await rpc.getBlock({ blockTag: 'latest' })
      const base = block.baseFeePerGas ?? 0n
      let tip = await rpc.estimateMaxPriorityFeePerGas().catch(() => 0n)
      const floor = network.minPriorityFeeWei ?? 0n
      if (tip < floor) tip = floor
      // Twice the base fee: room for six full blocks of base-fee growth; we pay the actual price only.
      return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip }
    },

    async sign(c, nonce, gas, fees) {
      const raw = await account.signTransaction({
        type: 'eip1559',
        chainId: network.chainId,
        to: mandates,
        data: data(c),
        nonce,
        gas,
        maxFeePerGas: fees.maxFeePerGas,
        maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        value: 0n,
      })
      return { raw, hash: keccak256(raw) }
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

    async broadcast(raw) {
      try {
        await rpc.sendRawTransaction({ serializedTransaction: raw })
      } catch (error) {
        const text = error instanceof Error ? error.message.toLowerCase() : ''
        if (text.includes('already known') || text.includes('nonce too low') || text.includes('known transaction')) return
        throw error
      }
    },

    async receipt(hash, chargeRef) {
      let r
      try {
        r = await rpc.getTransactionReceipt({ hash })
      } catch (error) {
        // Only a definite "no such receipt" means not mined. A timeout, a 429 or "indexing in
        // progress" is not an answer: deciding "dropped" on it could charge the customer twice.
        if (error instanceof TransactionReceiptNotFoundError) return null
        throw new ChainUnavailableError(`${network.id}: receipt read failed`, { cause: error })
      }
      let outcome: Receipt['outcome'] = null
      for (const log of r.logs) {
        if (getAddress(log.address) !== mandates) continue
        try {
          const e = decodeEventLog({ abi: loplyMandatesEventsAbi, topics: log.topics, data: log.data, strict: true })
          const ref = (e.args as { chargeRef?: string }).chargeRef?.toLowerCase()
          if (ref !== chargeRef.toLowerCase()) continue
          if (e.eventName === 'Charged') outcome = { kind: 'charged' }
          if (e.eventName === 'ChargeFailed') outcome = { kind: 'charge_failed', reason: contractReasons[(e.args as { reason: number }).reason] ?? 'Unknown' }
        } catch {
          // Not one of the events we decode.
        }
      }
      return { status: r.status, blockNumber: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, outcome }
    },
  }
}
