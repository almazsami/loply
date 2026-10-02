import { describe, expect, test } from 'bun:test'
import { keccak256, parseTransaction, type Hex, type PublicClient } from 'viem'
import { generatePrivateKey } from 'viem/accounts'

import { loadNetworks } from '../chains/networks'
import { createChainWriter, TRANSFER_GAS_RESERVE } from './chain-writer'

const [amoy] = loadNetworks({ LOPLY_NETWORKS: 'polygon-amoy' })
const call = { mandateId: 7n, amount: 4_120_000n, chargeRef: `0x${'ab'.repeat(32)}` as Hex }

function fakeClient(over: Partial<Record<string, unknown>> = {}) {
  return {
    estimateGas: async () => 70_000n,
    getBlock: async () => ({ baseFeePerGas: 30_000_000_000n }),
    estimateMaxPriorityFeePerGas: async () => 1_000_000_000n,
    ...over,
  } as unknown as PublicClient
}

describe('chain writer', () => {
  test('gas limit is the estimate plus 100 000, not a multiple (AGENTS.md, stage 3)', async () => {
    expect(TRANSFER_GAS_RESERVE).toBe(100_000n)
    const w = createChainWriter(amoy!, generatePrivateKey(), fakeClient())
    expect(await w.gasLimit(call)).toBe(170_000n)
    const big = createChainWriter(amoy!, generatePrivateKey(), fakeClient({ estimateGas: async () => 1_000_000n }))
    expect(await big.gasLimit(call)).toBe(1_100_000n)
  })

  test('the tip never goes under the network floor (Amoy 25 gwei)', async () => {
    const w = createChainWriter(amoy!, generatePrivateKey(), fakeClient())
    expect(await w.fees()).toEqual({ maxPriorityFeePerGas: 25_000_000_000n, maxFeePerGas: 85_000_000_000n })
  })

  test('a signed charge is chargeBatch on our contract, for our chain id, and its hash is the hash of its bytes', async () => {
    const w = createChainWriter(amoy!, generatePrivateKey(), fakeClient())
    const fees = { maxFeePerGas: 85_000_000_000n, maxPriorityFeePerGas: 25_000_000_000n }
    const a = await w.sign(call, 3, 170_000n, fees)
    const b = await w.sign(call, 3, 170_000n, fees)
    expect(a).toEqual(b) // deterministic: re-signing the same attempt gives the same transaction
    expect(a.hash).toBe(keccak256(a.raw))
    const tx = parseTransaction(a.raw)
    expect(tx).toMatchObject({ chainId: 80002, nonce: 3, gas: 170_000n, to: amoy!.mandates!.toLowerCase() })
    expect(tx.value ?? 0n).toBe(0n)
    expect(tx.data!.slice(0, 10)).toBe('0xdaf5c2a7') // chargeBatch(uint256[],uint256[],bytes32[])
  })

  test('receipt: "not found" is null, any other failure is an error, never "not mined"', async () => {
    const { TransactionReceiptNotFoundError, TransactionNotFoundError } = await import('viem')
    const hash = `0x${'11'.repeat(32)}` as Hex
    const missing = createChainWriter(amoy!, generatePrivateKey(), fakeClient({ getTransactionReceipt: async () => { throw new TransactionReceiptNotFoundError({ hash }) }, getTransaction: async () => { throw new TransactionNotFoundError({ hash }) } }))
    expect(await missing.receipt(hash, call.chargeRef)).toBeNull()
    expect(await missing.known(hash)).toBe(false)
    const flaky = createChainWriter(amoy!, generatePrivateKey(), fakeClient({ getTransactionReceipt: async () => { throw new Error('429 Too Many Requests') }, getTransaction: async () => { throw new Error('timeout') } }))
    await expect(flaky.receipt(hash, call.chargeRef)).rejects.toThrow('receipt read failed')
    await expect(flaky.known(hash)).rejects.toThrow('transaction read failed')
  })
})
