import { BaseError, createPublicClient, decodeErrorResult, defineChain, encodeFunctionData, fallback, http, maxUint256, type Address, type Hex, type PublicClient } from 'viem'

import { erc20CheckoutAbi, erc20ReadAbi, loplyMandatesCheckoutAbi } from '../chains/evm/abi'
import type { EvmNetwork } from '../chains/networks'

/**
 * Free reads checkout makes before the payer signs anything (docs/specs/checkout.md §5). Nothing
 * here sends a transaction or holds a key.
 */

export type Terms = {
  token: Address
  price: bigint
  capPerPeriod: bigint
  period: number
  maxCycles: number
  expiry: number
  checkoutRef: Hex
}

export type PayerState = {
  balance: bigint
  allowance: bigint
  native: bigint
  /** Next nonce of createMandateWithSig for this payer. */
  mandateNonce: bigint
  /** Next EIP-2612 nonce on the token; null when the token has no permit we use. */
  permitNonce: bigint | null
}

export type CheckoutChain = {
  payerState(payer: Address, token: Address, withPermit: boolean): Promise<PayerState>
  /**
   * Gas the payer's own transactions need (approve when short, then createMandate) at today's
   * price, in wei, or a revert reason when createMandate would fail (the free dry run, §5).
   */
  payerGas(payer: Address, terms: Terms, needsApprove: boolean): Promise<{ wei: bigint } | { revert: string }>
  /** A contract wallet (or an EIP-7702 account): its signature is judged by the dry run, not by recovery. */
  hasCode(address: Address): Promise<boolean>
  /** EIP-712 signature check that also asks contract wallets (EIP-1271); never throws on a bad signature. */
  verifyTyped(params: Parameters<PublicClient['verifyTypedData']>[0]): Promise<boolean>
}

export function rpcClient(network: EvmNetwork): PublicClient {
  const chain = defineChain({
    id: network.chainId,
    name: network.id,
    nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [...network.rpcUrls] } },
  })
  // No block-number cache: a check right after a top-up must see the top-up (stage 5 lesson).
  return createPublicClient({ chain, cacheTime: 0, transport: fallback(network.rpcUrls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) })
}

export function createCheckoutChain(network: EvmNetwork, client: PublicClient = rpcClient(network)): CheckoutChain {
  if (!network.mandates) throw new Error(`${network.id}: no mandates contract`)
  const mandates = network.mandates
  return {
    async payerState(payer, token, withPermit) {
      const [balance, allowance, native, mandateNonce, permitNonce] = await Promise.all([
        client.readContract({ address: token, abi: erc20ReadAbi, functionName: 'balanceOf', args: [payer] }),
        client.readContract({ address: token, abi: erc20ReadAbi, functionName: 'allowance', args: [payer, mandates] }),
        client.getBalance({ address: payer }),
        client.readContract({ address: mandates, abi: loplyMandatesCheckoutAbi, functionName: 'nonces', args: [payer] }),
        withPermit ? client.readContract({ address: token, abi: erc20CheckoutAbi, functionName: 'nonces', args: [payer] }) : Promise.resolve(null),
      ])
      return { balance, allowance, native, mandateNonce, permitNonce }
    },

    async payerGas(payer, terms, needsApprove) {
      const create = encodeFunctionData({
        abi: loplyMandatesCheckoutAbi,
        functionName: 'createMandate',
        args: [terms.token, terms.price, terms.capPerPeriod, terms.period, terms.maxCycles, terms.expiry, terms.checkoutRef],
      })
      // eth_call first: it hands back the revert data, which the gas estimate does not.
      try {
        await client.call({ account: payer, to: mandates, data: create })
      } catch (error) {
        return { revert: revertName(error) }
      }
      let gas = await client.estimateGas({ account: payer, to: mandates, data: create })
      if (needsApprove) {
        const approve = encodeFunctionData({ abi: erc20CheckoutAbi, functionName: 'approve', args: [mandates, maxUint256] })
        gas += await client.estimateGas({ account: payer, to: terms.token, data: approve })
      }
      const price = await client.getGasPrice()
      return { wei: gas * price }
    },

    async hasCode(address) {
      const code = await client.getCode({ address })
      return code !== undefined && code !== '0x'
    },

    async verifyTyped(params) {
      try {
        return await client.verifyTypedData(params)
      } catch {
        return false
      }
    },
  }
}

/** Errors createMandate can revert with (contracts/src/LoplyMandates.sol, OpenZeppelin Pausable). */
const createErrorsAbi = ['TokenNotAllowed', 'InvalidPrice', 'InvalidCap', 'PeriodTooShort', 'InvalidExpiry', 'EnforcedPause'].map(
  (name) => ({ type: 'error', name, inputs: [] }) as const,
)

/** The contract's error name from the revert data, else a generic label: never the node's text (it may quote an RPC URL). */
export function revertName(error: unknown): string {
  // Nodes put the revert data on different layers of viem's error chain (anvil: the RPC error).
  const holder = error instanceof BaseError ? error.walk((e) => typeof (e as { data?: unknown }).data === 'string') : null
  const data = (holder as { data?: unknown } | null)?.data
  if (typeof data === 'string' && data.length >= 10) {
    try {
      return decodeErrorResult({ abi: createErrorsAbi, data: data as Hex }).errorName
    } catch {
      // Not one of ours.
    }
  }
  return 'simulation_failed'
}
