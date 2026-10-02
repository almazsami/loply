import { createPublicClient, fallback, getAddress, http, isAddress, type Address, type PublicClient } from 'viem'

import {
  ChainMismatchError,
  ChainUnavailableError,
  contractReasons,
  InvalidMandateRefError,
  type ChainAdapter,
  type ChargePreview,
  type ChargeReason,
  type ChargeRequest,
  type MandateRef,
  type MandateState,
} from '../adapter'
import type { EvmNetwork, TokenSymbol } from '../networks'
import { erc20ReadAbi, loplyMandatesReadAbi, mandateStatus } from './abi'
import { createEvmReader } from './evm-reader'

const maxUint256 = 2n ** 256n - 1n

/**
 * `client` serves the free reads (mandate state, previews). The confirmation reads go to every
 * provider separately through `createEvmReader`; `witnesses` replaces those providers in tests.
 */
export function createEvmAdapter(network: EvmNetwork, client?: PublicClient, witnesses?: PublicClient[]): ChainAdapter {
  const reader = createEvmReader(network, witnesses)
  const rpc =
    client ??
    createPublicClient({
      transport: fallback(network.rpcUrls.map((url) => http(url, { timeout: 10_000, retryCount: 1 }))),
    })

  // Checked once per adapter; a failed check is retried on the next call, a mismatch never passes.
  let chainChecked: Promise<void> | null = null
  function ensureChain() {
    chainChecked ??= (async () => {
      let actual: number
      try {
        actual = await rpc.getChainId()
      } catch (error) {
        throw new ChainUnavailableError(`${network.id}: no RPC answered`, { cause: error })
      }
      if (actual !== network.chainId) {
        throw new ChainMismatchError(`${network.id}: node reports chain ${actual}, expected ${network.chainId}`)
      }
    })().catch((error) => {
      if (!(error instanceof ChainMismatchError)) chainChecked = null
      throw error
    })
    return chainChecked
  }

  async function pinnedBlock() {
    await ensureChain()
    try {
      // No cache: viem keeps the block number for 4 s by default, and a free check on a 4-second-old
      // state can pass a charge the chain then refuses (gas burnt) or miss a top-up.
      return await rpc.getBlockNumber({ cacheTime: 0 })
    } catch (error) {
      throw new ChainUnavailableError(`${network.id}: no RPC answered`, { cause: error })
    }
  }

  function parseRef(ref: MandateRef): { contract: Address; id: bigint } {
    if (network.mandates === null) {
      throw new InvalidMandateRefError(`${network.id}: no mandates contract configured`)
    }
    const parts = ref.split(':')
    const [net, contract, rawId] = parts
    if (parts.length !== 3 || net !== network.id) {
      throw new InvalidMandateRefError(`Not a ${network.id} mandate reference`)
    }
    // Only our own contract: any other address could answer "ok" to anything.
    if (!contract || !isAddress(contract, { strict: false }) || getAddress(contract) !== network.mandates) {
      throw new InvalidMandateRefError(`Mandate reference is not for the configured ${network.id} contract`)
    }
    if (!rawId || !/^[1-9][0-9]{0,77}$/.test(rawId) || BigInt(rawId) > maxUint256) {
      throw new InvalidMandateRefError('Mandate id must be a positive integer')
    }
    return { contract: network.mandates, id: BigInt(rawId) }
  }

  function tokenSymbol(address: Address): TokenSymbol | null {
    for (const [symbol, token] of Object.entries(network.tokens)) {
      if (token && token.address === address) return symbol as TokenSymbol
    }
    return null
  }

  return {
    network: network.id,

    tip: reader.tip,
    blockAt: reader.blockAt,
    events: reader.events,
    verify: reader.verify,

    async getMandate(ref) {
      const { contract, id } = parseRef(ref)
      const blockNumber = await pinnedBlock()
      let m
      try {
        m = await rpc.readContract({
          address: contract,
          abi: loplyMandatesReadAbi,
          functionName: 'getMandate',
          args: [id],
          blockNumber,
        })
      } catch (error) {
        throw new ChainUnavailableError(`${network.id}: getMandate failed`, { cause: error })
      }
      if (m.status === mandateStatus.None) return null
      if (m.status !== mandateStatus.Active && m.status !== mandateStatus.Cancelled) {
        throw new Error(`${network.id}: unknown mandate status ${m.status}`)
      }
      const token = getAddress(m.token)
      return {
        ref,
        network: network.id,
        id,
        status: m.status === mandateStatus.Active ? 'active' : 'cancelled',
        payer: getAddress(m.payer),
        token: { address: token, symbol: tokenSymbol(token) },
        price: m.price,
        capPerPeriod: m.capPerPeriod,
        period: m.period,
        windowStart: m.windowStart === 0 ? null : m.windowStart,
        chargedInWindow: m.chargedInWindow,
        cyclesDone: m.cyclesDone,
        maxCycles: m.maxCycles === 0 ? null : m.maxCycles,
        expiry: m.expiry,
        blockNumber,
      } satisfies MandateState
    },

    async payerFunds(token, payer) {
      if (network.mandates === null) throw new InvalidMandateRefError(`${network.id}: no mandates contract configured`)
      // Only our configured tokens: an arbitrary contract could answer anything.
      if (!Object.values(network.tokens).some((t) => t && t.address === getAddress(token))) {
        throw new InvalidMandateRefError(`${network.id}: not a configured token`)
      }
      const blockNumber = await pinnedBlock()
      try {
        const [balance, allowance] = await Promise.all([
          rpc.readContract({ address: token, abi: erc20ReadAbi, functionName: 'balanceOf', args: [payer], blockNumber }),
          rpc.readContract({ address: token, abi: erc20ReadAbi, functionName: 'allowance', args: [payer, network.mandates], blockNumber }),
        ])
        return { balance, allowance, blockNumber }
      } catch (error) {
        throw new ChainUnavailableError(`${network.id}: token read failed`, { cause: error })
      }
    },

    async previewCharges(reqs) {
      // Validate everything before touching the network: a bad request is the caller's bug.
      const parsed = reqs.map((req) => {
        if (typeof req.amount !== 'bigint' || req.amount < 0n || req.amount > maxUint256) {
          throw new InvalidMandateRefError('Amount must be a non-negative uint256 bigint')
        }
        return { req, ...parseRef(req.mandate) }
      })
      if (parsed.length === 0) return []

      let blockNumber: bigint
      try {
        blockNumber = await pinnedBlock()
      } catch (error) {
        if (error instanceof ChainUnavailableError) {
          return reqs.map((req) => ({ req, ok: false, reason: 'ChainUnavailable' as const }))
        }
        throw error
      }

      return Promise.all(
        parsed.map(async ({ req, contract, id }): Promise<ChargePreview> => {
          try {
            const [ok, index] = await rpc.readContract({
              address: contract,
              abi: loplyMandatesReadAbi,
              functionName: 'previewCharge',
              args: [id, req.amount],
              blockNumber,
            })
            const reason: ChargeReason = contractReasons[index] ?? 'Unknown'
            // ok and reason must agree; anything else is not something to act on.
            if (ok !== (reason === 'None')) return { req, ok: false, reason: 'Unknown' }
            return { req, ok, reason }
          } catch {
            return { req, ok: false, reason: 'ChainUnavailable' }
          }
        }),
      )
    },
  }
}

export type { ChargeRequest }
