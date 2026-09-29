import { createPublicClient, fallback, getAddress, http, isAddress, type Address, type PublicClient } from 'viem'

import {
  type BlockRef,
  type ChainEvent,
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
  type Observed,
} from '../adapter'
import type { EvmNetwork, TokenSymbol } from '../networks'
import { erc20TransferEventAbi, loplyMandatesEventsAbi, loplyMandatesReadAbi, mandateStatus } from './abi'

const maxUint256 = 2n ** 256n - 1n
/** Public nodes reject wide `eth_getLogs`; the service asks for at most 1000 blocks (spec §2). */
const maxEventRange = 5_000n

export function createEvmAdapter(network: EvmNetwork, client?: PublicClient): ChainAdapter {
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
      return await rpc.getBlockNumber()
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

  async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
    await ensureChain()
    try {
      return await fn()
    } catch (error) {
      throw new ChainUnavailableError(`${network.id}: ${what} failed`, { cause: error })
    }
  }

  function blockRef(block: { number: bigint | null; hash: string | null } | null, what: string): BlockRef {
    // A node without the block (lagging behind a load balancer) must not look like "no events".
    if (!block || block.number === null || !block.hash) {
      throw new ChainUnavailableError(`${network.id}: node has no ${what} block`)
    }
    return { number: block.number, hash: block.hash }
  }

  async function events(from: bigint, to: bigint): Promise<Observed[]> {
    if (network.mandates === null) throw new InvalidMandateRefError(`${network.id}: no mandates contract configured`)
    if (from < 0n || to < from || to - from >= maxEventRange) {
      throw new RangeError(`${network.id}: bad block range ${from}..${to}`)
    }
    const mandates = network.mandates
    const tokens = Object.values(network.tokens).map((t) => t!.address)
    const range = { fromBlock: from, toBlock: to }

    const [contractLogs, transferLogs] = await call('eth_getLogs', () =>
      Promise.all([
        rpc.getLogs({ address: mandates, events: loplyMandatesEventsAbi, strict: true, ...range }),
        network.treasuries.length === 0 || tokens.length === 0
          ? Promise.resolve([])
          : rpc.getLogs({
              address: tokens,
              event: erc20TransferEventAbi,
              args: { to: [...network.treasuries] },
              strict: true,
              ...range,
            }),
      ]),
    )

    // Never trust the node's filtering: check every log is ours, in range and from one fork.
    const hashAt = new Map<bigint, string>()
    function position(log: {
      address: string
      blockNumber: bigint | null
      blockHash: string | null
      transactionHash: string | null
      logIndex: number | null
      removed: boolean
    }, expected: readonly Address[]) {
      const { blockNumber, blockHash, transactionHash, logIndex } = log
      if (blockNumber === null || !blockHash || !transactionHash || logIndex === null || log.removed) {
        throw new ChainUnavailableError(`${network.id}: node returned an incomplete log`)
      }
      if (!expected.includes(getAddress(log.address)) || blockNumber < from || blockNumber > to) {
        throw new ChainUnavailableError(`${network.id}: node returned a log outside the filter`)
      }
      const known = hashAt.get(blockNumber)
      if (known !== undefined && known !== blockHash) {
        throw new ChainUnavailableError(`${network.id}: logs from two forks at block ${blockNumber}`)
      }
      hashAt.set(blockNumber, blockHash)
      return { tx: transactionHash, logIndex, block: { number: blockNumber, hash: blockHash } }
    }

    type Positioned = { tx: string; logIndex: number; block: BlockRef; event: ChainEvent }
    const out: Positioned[] = []
    // Charges per transaction, to tell a mandate charge from a stray transfer to the treasury.
    const charged = new Map<string, Map<string, number>>()
    const chargeKey = (token: string, from: string, to: string, amount: bigint) =>
      `${getAddress(token)}|${getAddress(from)}|${getAddress(to)}|${amount}`

    for (const log of contractLogs) {
      const pos = position(log, [mandates])
      let event: ChainEvent
      switch (log.eventName) {
        case 'MandateCreated':
          event = {
            kind: 'mandate_created',
            mandateId: log.args.mandateId,
            payer: getAddress(log.args.payer),
            token: getAddress(log.args.token),
            price: log.args.price,
            capPerPeriod: log.args.capPerPeriod,
            period: log.args.period,
            maxCycles: log.args.maxCycles,
            expiry: log.args.expiry,
            checkoutRef: log.args.checkoutRef,
          }
          break
        case 'Charged': {
          event = {
            kind: 'charged',
            mandateId: log.args.mandateId,
            payer: getAddress(log.args.payer),
            token: getAddress(log.args.token),
            treasury: getAddress(log.args.treasury),
            amount: log.args.amount,
            cycle: log.args.cycle,
            chargedInWindow: log.args.chargedInWindow,
            chargeRef: log.args.chargeRef,
          }
          const perTx = charged.get(pos.tx) ?? new Map<string, number>()
          const key = chargeKey(log.args.token, log.args.payer, log.args.treasury, log.args.amount)
          perTx.set(key, (perTx.get(key) ?? 0) + 1)
          charged.set(pos.tx, perTx)
          break
        }
        case 'ChargeFailed':
          event = {
            kind: 'charge_failed',
            mandateId: log.args.mandateId,
            chargeRef: log.args.chargeRef,
            reason: contractReasons[log.args.reason] ?? 'Unknown',
          }
          break
        case 'MandateCancelled':
          event = { kind: 'mandate_cancelled', mandateId: log.args.mandateId }
          break
        case 'CapUpdated':
          event = { kind: 'cap_updated', mandateId: log.args.mandateId, oldCap: log.args.oldCap, newCap: log.args.newCap }
          break
        case 'TreasuryChanged':
          event = {
            kind: 'treasury_changed',
            previousTreasury: getAddress(log.args.previousTreasury),
            newTreasury: getAddress(log.args.newTreasury),
          }
          break
      }
      out.push({ ...pos, event })
    }

    for (const log of transferLogs) {
      const pos = position(log, tokens)
      const { from: sender, to: recipient, value } = log.args
      const perTx = charged.get(pos.tx)
      const key = chargeKey(log.address, sender, recipient, value)
      const matches = perTx?.get(key) ?? 0
      if (matches > 0) {
        // The token movement of a charge we already have as `Charged`.
        perTx!.set(key, matches - 1)
        continue
      }
      out.push({
        ...pos,
        event: {
          kind: 'treasury_inflow',
          token: getAddress(log.address),
          from: getAddress(sender),
          to: getAddress(recipient),
          amount: value,
        },
      })
    }

    out.sort((x, y) => (x.block.number === y.block.number ? x.logIndex - y.logIndex : x.block.number < y.block.number ? -1 : 1))
    return out.map(({ tx, logIndex, block, event }) => ({
      network: network.id,
      eventId: `${tx}:${logIndex}`,
      tx,
      block,
      event,
    }))
  }

  return {
    network: network.id,

    async tip() {
      const [latest, finalized] = await call('eth_getBlockByNumber', () =>
        Promise.all([rpc.getBlock({ blockTag: 'latest' }), rpc.getBlock({ blockTag: 'finalized' })]),
      )
      return { latest: blockRef(latest, 'latest'), finalized: blockRef(finalized, 'finalized') }
    },

    async blockAt(number) {
      return blockRef(await call('eth_getBlockByNumber', () => rpc.getBlock({ blockNumber: number })), `#${number}`)
    },

    events,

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
