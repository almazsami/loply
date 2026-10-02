import {
  createPublicClient,
  decodeEventLog,
  encodeEventTopics,
  getAddress,
  http,
  numberToHex,
  toEventSelector,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem'

import {
  ChainMismatchError,
  ChainUnavailableError,
  contractReasons,
  InvalidMandateRefError,
  type BlockRef,
  type ChainEvent,
  type ChainTip,
  type Observed,
} from '../adapter'
import type { EvmNetwork } from '../networks'
import { erc20TransferEventAbi, loplyMandatesEventsAbi } from './abi'

/**
 * What the confirmation service reads from an EVM chain. Money depends on these answers, so none of
 * them comes from a single node (CLAUDE.md §4, confirmation-service-spec §5): every call goes to
 * every configured provider, at least `quorum` must answer, and all answers must be identical.
 * A disagreement is ChainUnavailable - the service waits, it never picks one.
 */

/** Public nodes reject wide `eth_getLogs`; the service asks for at most 1000 blocks (spec §2). */
const maxEventRange = 5_000n

/** Money went to, or may go to, a treasury that is not in our config: stop and have a person look. */
export class UnknownTreasuryError extends Error {
  override name = 'UnknownTreasuryError'
}

type RawLog = {
  address: Address
  topics: [Hex, ...Hex[]] | []
  data: Hex
  blockNumber: Hex | null
  blockHash: Hex | null
  transactionHash: Hex | null
  logIndex: Hex | null
  removed?: boolean
}

type Decoded = { tx: string; logIndex: number; block: BlockRef; event: ChainEvent }

const mandateSelectors = new Set(loplyMandatesEventsAbi.map((e) => toEventSelector(e)))
const transferSelector = toEventSelector(erc20TransferEventAbi)

export function createEvmReader(network: EvmNetwork, witnesses?: PublicClient[]) {
  const clients =
    witnesses ??
    network.rpcUrls.map((url) => createPublicClient({ transport: http(url, { timeout: 10_000, retryCount: 1 }) }))
  // Mainnet: two providers must answer (networks.ts refuses fewer URLs). Everyone who answers must agree.
  const quorum = network.confirmQuorum
  const treasuries = new Set(network.treasuries.map((t) => getAddress(t)))
  const payouts = new Set(network.payouts.map((t) => getAddress(t)))

  // Every provider is checked for the chain id, not only the first to answer.
  const checked = new Map<PublicClient, Promise<void>>()
  function ensureChain(client: PublicClient) {
    let check = checked.get(client)
    if (!check) {
      check = client.getChainId().then((actual) => {
        if (actual !== network.chainId) {
          throw new ChainMismatchError(`${network.id}: a node reports chain ${actual}, expected ${network.chainId}`)
        }
      })
      // A network error is retried next time; a mismatch is remembered for good.
      check.catch((error) => {
        if (!(error instanceof ChainMismatchError)) checked.delete(client)
      })
      checked.set(client, check)
    }
    return check
  }

  /** Runs `fn` on every provider; returns the answers of those that succeeded (at least `quorum`). */
  async function ask<T>(what: string, fn: (client: PublicClient) => Promise<T>): Promise<T[]> {
    const settled = await Promise.allSettled(
      clients.map(async (client) => {
        await ensureChain(client)
        return fn(client)
      }),
    )
    const failures = settled.flatMap((s) => (s.status === 'rejected' ? [s.reason as unknown] : []))
    const mismatch = failures.find((e) => e instanceof ChainMismatchError)
    if (mismatch) throw mismatch
    // A halt needs the quorum to agree; a single provider must not be able to stop a network.
    const unknownTreasury = failures.filter((e) => e instanceof UnknownTreasuryError)
    if (unknownTreasury.length >= quorum) throw unknownTreasury[0]
    const answers = settled.flatMap((s) => (s.status === 'fulfilled' ? [s.value] : []))
    if (answers.length < quorum) {
      const cause = failures[0]
      // Our own messages only: a viem error can quote the RPC URL, and URLs may carry API keys.
      const reason = cause instanceof ChainUnavailableError ? ` (${cause.message})` : ''
      throw new ChainUnavailableError(`${network.id}: ${what}: ${answers.length} of ${quorum} providers answered${reason}`, { cause })
    }
    return answers
  }

  /** The single answer all providers agree on. */
  async function agreed<T>(what: string, fn: (client: PublicClient) => Promise<T>): Promise<T> {
    const answers = await ask(what, fn)
    const first = canonical(answers[0])
    if (answers.some((a) => canonical(a) !== first)) {
      throw new ChainUnavailableError(`${network.id}: providers disagree on ${what}`)
    }
    return answers[0]!
  }

  function blockRef(block: { number: bigint | null; hash: string | null } | null, what: string): BlockRef {
    // A node without the block (lagging behind a load balancer) must not look like "no events".
    if (!block || block.number === null || !block.hash) {
      throw new ChainUnavailableError(`${network.id}: node has no ${what} block`)
    }
    return { number: block.number, hash: block.hash }
  }

  function position(log: RawLog, from: bigint, to: bigint, expected: ReadonlySet<Address>) {
    const { blockNumber, blockHash, transactionHash, logIndex } = log
    if (blockNumber === null || !blockHash || !transactionHash || logIndex === null || log.removed) {
      throw new ChainUnavailableError(`${network.id}: node returned an incomplete log`)
    }
    const number = BigInt(blockNumber)
    if (!expected.has(getAddress(log.address)) || number < from || number > to) {
      throw new ChainUnavailableError(`${network.id}: node returned a log outside the filter`)
    }
    return { tx: transactionHash, logIndex: Number(logIndex), block: { number, hash: blockHash } }
  }

  /** Decodes one of our contract's logs; null for contract events we do not follow. Throws on a bad log. */
  function decodeMandateLog(log: RawLog): ChainEvent | null {
    const selector = log.topics[0]
    if (!selector || !mandateSelectors.has(selector)) return null
    // An event we follow that does not decode means our ABI and the contract disagree: never skip it.
    const { eventName, args: a } = decodeEventLog({
      abi: loplyMandatesEventsAbi,
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
      strict: true,
    })
    switch (eventName) {
      case 'MandateCreated':
        return {
          kind: 'mandate_created',
          mandateId: a.mandateId,
          payer: getAddress(a.payer),
          token: getAddress(a.token),
          price: a.price,
          capPerPeriod: a.capPerPeriod,
          period: a.period,
          maxCycles: a.maxCycles,
          expiry: a.expiry,
          checkoutRef: a.checkoutRef,
        }
      case 'Charged': {
        const treasury = getAddress(a.treasury)
        if (!treasuries.has(treasury)) {
          throw new UnknownTreasuryError(`${network.id}: a charge paid a treasury that is not configured`)
        }
        return {
          kind: 'charged',
          mandateId: a.mandateId,
          payer: getAddress(a.payer),
          token: getAddress(a.token),
          treasury,
          amount: a.amount,
          cycle: a.cycle,
          chargedInWindow: a.chargedInWindow,
          chargeRef: a.chargeRef,
        }
      }
      case 'ChargeFailed':
        return { kind: 'charge_failed', mandateId: a.mandateId, chargeRef: a.chargeRef, reason: contractReasons[a.reason] ?? 'Unknown' }
      case 'MandateCancelled':
        return { kind: 'mandate_cancelled', mandateId: a.mandateId }
      case 'CapUpdated':
        return { kind: 'cap_updated', mandateId: a.mandateId, oldCap: a.oldCap, newCap: a.newCap }
      case 'TreasuryProposed':
        // Recorded, not refused: the 48 h timelock exists so that we notice this in time.
        return { kind: 'treasury_proposed', newTreasury: getAddress(a.newTreasury), eta: a.eta }
      case 'TreasuryChanged': {
        const next = getAddress(a.newTreasury)
        if (!treasuries.has(next)) {
          throw new UnknownTreasuryError(`${network.id}: the contract switched to a treasury that is not configured`)
        }
        return { kind: 'treasury_changed', previousTreasury: getAddress(a.previousTreasury), newTreasury: next }
      }
    }
  }

  function decodeTransfer(log: RawLog): { token: Address; from: Address; to: Address; amount: bigint } {
    const { args } = decodeEventLog({
      abi: [erc20TransferEventAbi],
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data,
      strict: true,
    })
    return { token: getAddress(log.address), from: getAddress(args.from), to: getAddress(args.to), amount: args.value }
  }

  const chargeKey = (token: string, from: string, to: string, amount: bigint) =>
    `${getAddress(token)}|${getAddress(from)}|${getAddress(to)}|${amount}`

  async function readEvents(client: PublicClient, from: bigint, to: bigint): Promise<Decoded[]> {
    const mandates = network.mandates!
    const tokens = Object.values(network.tokens).map((t) => t!.address)
    const range = { fromBlock: numberToHex(from), toBlock: numberToHex(to) }
    const getLogs = (filter: Record<string, unknown>) =>
      client.request({ method: 'eth_getLogs', params: [{ ...filter, ...range } as never] }) as Promise<RawLog[]>

    const addressTopics = (side: 'from' | 'to', addresses: Set<Address>) =>
      [...addresses].map((t) => encodeEventTopics({ abi: [erc20TransferEventAbi], args: { [side]: t } })[side === 'from' ? 1 : 2]!)
    const treasuryTopics = (side: 'from' | 'to') => addressTopics(side, treasuries)
    const noTransfers = treasuries.size === 0 || tokens.length === 0
    const [contractLogs, transferLogs, outflowLogs] = await Promise.all([
      getLogs({ address: mandates }),
      noTransfers ? Promise.resolve([] as RawLog[]) : getLogs({ address: tokens, topics: [transferSelector, null, treasuryTopics('to')] }),
      // Money leaving a treasury or our payout address: one call per range, ~43k a month per network
      // at the final pass pace, inside Ankr's free quota with the rest (confirmation spec §8).
      noTransfers ? Promise.resolve([] as RawLog[]) : getLogs({ address: tokens, topics: [transferSelector, addressTopics('from', new Set([...treasuries, ...payouts]))] }),
    ])

    const hashAt = new Map<bigint, string>()
    const oneFork = (block: BlockRef) => {
      const known = hashAt.get(block.number)
      if (known !== undefined && known !== block.hash) {
        throw new ChainUnavailableError(`${network.id}: logs from two forks at block ${block.number}`)
      }
      hashAt.set(block.number, block.hash)
    }

    const out: Decoded[] = []
    const charged = new Map<string, Map<string, number>>()
    for (const log of contractLogs) {
      const pos = position(log, from, to, new Set([mandates]))
      oneFork(pos.block)
      const event = decodeMandateLog(log)
      if (!event) continue
      if (event.kind === 'charged') {
        const perTx = charged.get(pos.tx) ?? new Map<string, number>()
        const key = chargeKey(event.token, event.payer, event.treasury, event.amount)
        perTx.set(key, (perTx.get(key) ?? 0) + 1)
        charged.set(pos.tx, perTx)
      }
      out.push({ ...pos, event })
    }
    for (const log of transferLogs) {
      const pos = position(log, from, to, new Set(tokens))
      oneFork(pos.block)
      const t = decodeTransfer(log)
      if (!treasuries.has(t.to)) throw new ChainUnavailableError(`${network.id}: node returned a log outside the filter`)
      const perTx = charged.get(pos.tx)
      const key = chargeKey(t.token, t.from, t.to, t.amount)
      const matches = perTx?.get(key) ?? 0
      if (matches > 0) {
        // The token movement of a charge we already have as `Charged`.
        perTx!.set(key, matches - 1)
        continue
      }
      out.push({ ...pos, event: { kind: 'treasury_inflow', ...t } })
    }
    for (const log of outflowLogs) {
      const pos = position(log, from, to, new Set(tokens))
      oneFork(pos.block)
      const t = decodeTransfer(log)
      if (treasuries.has(t.from)) out.push({ ...pos, event: { kind: 'treasury_outflow', ...t } })
      else if (payouts.has(t.from)) out.push({ ...pos, event: { kind: 'payout_outflow', ...t } })
      else throw new ChainUnavailableError(`${network.id}: node returned a log outside the filter`)
    }
    out.sort((x, y) => (x.block.number === y.block.number ? x.logIndex - y.logIndex : x.block.number < y.block.number ? -1 : 1))
    return out
  }

  return {
    async tip(): Promise<ChainTip> {
      const answers = await ask('the chain tip', async (client) => {
        const [latest, finalized] = await Promise.all([client.getBlock({ blockTag: 'latest' }), client.getBlock({ blockTag: 'finalized' })])
        const head = blockRef(latest, 'latest')
        const fin = blockRef(finalized, 'finalized')
        // Two calls to one provider can reach two replicas; on a 0.45 s chain the `finalized` answer
        // may be newer than the `latest` one (BSC testnet, 2026-09-29). A node that has the finalized
        // block has a head at least that high.
        return { latest: fin.number > head.number ? fin : head, finalized: fin }
      })
      // Most cautious view: the lowest head and the lowest finalized block any provider reports.
      const lowest = (refs: BlockRef[]) => refs.reduce((a, b) => (b.number < a.number ? b : a))
      const finalizeds = answers.map((a) => a.finalized)
      return {
        latest: lowest(answers.map((a) => a.latest)),
        finalized: lowest(finalizeds),
        finalizedHighest: finalizeds.reduce((a, b) => (b.number > a.number ? b : a)).number,
      }
    },

    async blockAt(number: bigint): Promise<BlockRef> {
      return agreed(`block ${number}`, async (client) => blockRef(await client.getBlock({ blockNumber: number }), `#${number}`))
    },

    async events(from: bigint, to: bigint): Promise<Observed[]> {
      if (network.mandates === null) throw new InvalidMandateRefError(`${network.id}: no mandates contract configured`)
      if (from < 0n || to < from || to - from >= maxEventRange) {
        throw new RangeError(`${network.id}: bad block range ${from}..${to}`)
      }
      const decoded = await agreed(`logs ${from}..${to}`, (client) => readEvents(client, from, to))
      return decoded.map(({ tx, logIndex, block, event }) => ({ network: network.id, eventId: `${tx}:${logIndex}`, tx, block, event }))
    },

    /**
     * CLAUDE.md §4: a payment is confirmed by the transaction receipt. Every provider must return a
     * successful receipt in the same block whose log at this index decodes to the same event.
     */
    async verify(o: Observed): Promise<void> {
      const logIndex = Number(o.eventId.split(':')[1])
      await agreed(`receipt ${o.tx}`, async (client) => {
        const receipt = await client.getTransactionReceipt({ hash: o.tx as Hex })
        if (receipt.status !== 'success' || receipt.blockHash !== o.block.hash || receipt.blockNumber !== o.block.number) {
          throw new ChainUnavailableError(`${network.id}: receipt does not match the log`)
        }
        const log = receipt.logs.find((l) => l.logIndex === logIndex)
        if (!log) throw new ChainUnavailableError(`${network.id}: receipt has no log ${logIndex}`)
        const raw = { ...log, blockNumber: numberToHex(log.blockNumber), logIndex: numberToHex(log.logIndex) } as unknown as RawLog
        const kind = o.event.kind
        const event = kind === 'treasury_inflow' || kind === 'treasury_outflow' || kind === 'payout_outflow' ? { kind, ...decodeTransfer(raw) } : decodeMandateLog(raw)
        if (canonical(event) !== canonical(o.event)) throw new ChainUnavailableError(`${network.id}: receipt log differs`)
        if (o.event.kind === 'treasury_inflow') {
          // A stray transfer must not be the token leg of a charge whose Charged log went missing.
          const e = o.event
          const hidden = receipt.logs.some((l) => {
            if (getAddress(l.address) !== network.mandates) return false
            const ev = decodeMandateLog({ ...l, blockNumber: null, logIndex: null } as unknown as RawLog)
            return ev?.kind === 'charged' && chargeKey(ev.token, ev.payer, ev.treasury, ev.amount) === chargeKey(e.token, e.from, e.to, e.amount)
          })
          if (hidden) throw new ChainUnavailableError(`${network.id}: a charge's transfer was reported as stray`)
        }
        return true
      })
    },
  }
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v))
}
