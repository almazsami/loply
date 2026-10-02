import { getAddress, isAddress, type Address } from 'viem'
import { z } from 'zod'

/**
 * EVM networks and tokens Loply knows about. Sources and verification dates:
 * - mainnet token addresses and decimals: ADR 0004; decimals re-read on-chain 2026-09-28.
 * - chain ids: `eth_chainId` against the default RPCs below, 2026-09-28.
 * - finality: `confirmation-service-spec.md` §finality - a block is final once it is not newer
 *   than the block tagged `finalized`; both testnets answered that tag on 2026-09-28.
 * Testnet contract and token addresses are our own deployments (contracts/deployments/).
 */

export type Chain = 'bsc' | 'polygon'
export type NetworkId = 'bsc' | 'polygon' | 'bsc-testnet' | 'polygon-amoy'
export type TokenSymbol = 'USDT' | 'USDC'

export type TokenConfig = {
  address: Address
  /** Minimal units per token = 10^decimals. Never hard-code this anywhere else. */
  decimals: number
  /**
   * EIP-2612 domain of the token, when checkout may use it (ADR 0005: Polygon only). `salt`: the
   * domain has `salt` = chain id instead of `chainId` (USDT0, research checkout-wallets-and-gas §1).
   */
  permit?: { name: string; version: string; domain: 'chainId' | 'salt' }
}

/**
 * Who pays the gas of signing a mandate at checkout (ADR 0005). `payer`: the customer, with one
 * small top-up of native coin per link on request; `sponsored`: the customer signs, we send.
 */
export type CheckoutGas = 'payer' | 'sponsored'

/**
 * Daily ceilings of what checkout spends on customers' gas (ADR 0005), counted in actions, and the
 * most one gas top-up may send, in wei: a gas price spike must not turn the button into a faucet.
 */
export type SponsorLimits = { perMerchantPerDay: number; perDay: number; maxGrantWei: bigint }

/**
 * Tariff of one network, ADR 0004: `commission` = price × commissionPpm / 1e6, rounded up to a whole
 * cent (owner's decision 2026-10-02); `transaction_fee` a fixed amount per charge. Integers only.
 * A plan freezes the tariff it was created with (api-spec §3.1): editing this changes new plans only.
 */
export type Tariff = {
  /** Parts per million of the price: 5000 = 0.5 %. */
  commissionPpm: number
  /** Fixed fee per charge, in US cents. Not a "network fee" and never called one (ADR 0004). */
  transactionFeeCents: number
  /** Mandate cap = price × this / 10000; mirrors `capMultiplierBps` of the contract (ADR 0003). */
  capMultiplierBps: number
}

/** ADR 0004: 0.5 % + $0.10 on every network; cap two prices (ADR 0003). */
const standardTariff: Tariff = { commissionPpm: 5_000, transactionFeeCents: 10, capMultiplierBps: 20_000 }

export type EvmNetwork = {
  id: NetworkId
  chain: Chain
  chainId: number
  testnet: boolean
  finality: 'finalized_tag'
  /**
   * Providers that must answer - identically - before an event may become final (evm-reader.ts).
   * Mainnet: 2, so no single node decides about money. Testnet: 1, because free providers that
   * serve `eth_getLogs` without an API key were found for one provider per network only
   * (2026-09-29); whoever else answers must still agree, and every event is checked by its receipt.
   */
  confirmQuorum: 1 | 2
  rpcUrls: readonly string[]
  mandates: Address | null
  /** Block the mandates contract was deployed at: event scanning starts here. */
  startBlock: bigint | null
  /**
   * Treasury addresses of this contract, current and past. A token transfer into one of them that
   * no `Charged` event explains is recorded as `unattributed`.
   */
  treasuries: readonly Address[]
  /** Our payout addresses. A sweep from a treasury may only go here (ledger-and-aml-spec §3.2). */
  payouts: readonly Address[]
  tokens: Partial<Record<TokenSymbol, TokenConfig>>
  tariff: Tariff
  /**
   * Lowest priority fee the network's validators accept, wei; null = whatever the node suggests.
   * Amoy: 25 gwei, the value our testnet scripts have used since 2026-09-28 (contracts/script/testnet.sh).
   */
  minPriorityFeeWei?: bigint | null
  checkoutGas: CheckoutGas
  sponsorLimits: SponsorLimits
  /**
   * What a payer's wallet needs to add or switch to the network (EIP-3085) and to link a
   * transaction. Public endpoints only: `rpcUrls` above may carry our API keys and must never
   * reach a browser.
   */
  wallet: { chainName: string; nativeSymbol: string; publicRpcUrl: string; explorer: string }
}

// 0.0002 of the native coin: approve + createMandate (~47k + ~121k gas, gas-report.md) at up to
// ~1.2 gwei. Above that the button refuses and the payer tops up themselves; raise it here if needed.
const standardSponsorLimits: SponsorLimits = { perMerchantPerDay: 200, perDay: 2_000, maxGrantWei: 200_000_000_000_000n }

const catalog: Record<NetworkId, Omit<EvmNetwork, 'rpcUrls'> & { defaultRpcUrls: string[] }> = {
  bsc: {
    id: 'bsc',
    chain: 'bsc',
    chainId: 56,
    testnet: false,
    finality: 'finalized_tag',
    confirmQuorum: 2,
    tariff: standardTariff,
    checkoutGas: 'payer',
    sponsorLimits: standardSponsorLimits,
    wallet: { chainName: 'BNB Smart Chain', nativeSymbol: 'BNB', publicRpcUrl: 'https://bsc-rpc.publicnode.com', explorer: 'https://bscscan.com' },
    // Only one free provider serves eth_getLogs without a key (2026-09-29: bnbchain dataseeds answer
    // "limit exceeded" even for 10 blocks; drpc free, zan, blastapi, meowrpc refuse or rate-limit).
    // Mainnet therefore needs RPC_URLS_BSC with a second provider and refuses to start without it.
    defaultRpcUrls: ['https://bsc-rpc.publicnode.com'],
    mandates: null,
    startBlock: null,
    treasuries: [],
    // Not created yet: a mainnet payout address comes with stage 8 (who signs, AGENTS.md).
    payouts: [],
    tokens: {
      // Binance-Peg USDT. USDC on BNB is deliberately absent (ADR 0004).
      USDT: { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
    },
  },
  polygon: {
    id: 'polygon',
    chain: 'polygon',
    chainId: 137,
    testnet: false,
    finality: 'finalized_tag',
    confirmQuorum: 2,
    tariff: standardTariff,
    checkoutGas: 'sponsored',
    sponsorLimits: standardSponsorLimits,
    wallet: { chainName: 'Polygon', nativeSymbol: 'POL', publicRpcUrl: 'https://polygon-bor-rpc.publicnode.com', explorer: 'https://polygonscan.com' },
    // Two independent providers at least: finality is decided only when they agree (evm-reader.ts).
    // Checked 2026-09-29: both answer chain 137 and agree on `finalized`. Not used: polygon-rpc.com
    // ("API key disabled"); 1rpc.io/matic (its `finalized` was ~1840 blocks, about an hour, behind -
    // safe, since the lowest answer wins, but every payment would wait that hour).
    defaultRpcUrls: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'],
    mandates: null,
    startBlock: null,
    treasuries: [],
    // Not created yet: a mainnet payout address comes with stage 8 (who signs, AGENTS.md).
    payouts: [],
    tokens: {
      // USDT0. Permit domain checked against the token on a fork, 2026-10-02 (contracts/test/fork/RealPermit.t.sol).
      USDT: { address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6, permit: { name: 'USDT0', version: '1', domain: 'salt' } },
      // Native Circle USDC; bridged USDC.e (0x2791...4174) must never be used (ADR 0004).
      USDC: { address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', decimals: 6, permit: { name: 'USD Coin', version: '2', domain: 'chainId' } },
    },
  },
  'bsc-testnet': {
    id: 'bsc-testnet',
    chain: 'bsc',
    chainId: 97,
    testnet: true,
    finality: 'finalized_tag',
    confirmQuorum: 1,
    tariff: standardTariff,
    checkoutGas: 'payer',
    sponsorLimits: standardSponsorLimits,
    wallet: { chainName: 'BNB Smart Chain Testnet', nativeSymbol: 'tBNB', publicRpcUrl: 'https://bsc-testnet-rpc.publicnode.com', explorer: 'https://testnet.bscscan.com' },
    defaultRpcUrls: ['https://bsc-testnet-rpc.publicnode.com', 'https://data-seed-prebsc-1-s1.bnbchain.org:8545'],
    // Version 2 (createMandateWithSig, ADR 0005) of 2026-10-02, contracts/deployments/bsc-testnet.json.
    // Version 1 (0x671c…32d0, block 133674293) is in contracts/deployments/v1/; its mandates are
    // never charged by this config (mandate.contract_address).
    mandates: '0x85e3Ca8aF733BD1AFCC5EE7bC89dfb177409b993',
    startBlock: 134440400n,
    treasuries: ['0x40e2Ccc53eCc3C2f61E628A01031143774B0af20'],
    // Test payout key of 2026-10-01 (~/.loply/testnet.env, PAYOUT_ADDRESS).
    payouts: ['0x3039D4Cb7De36d92D7290A1C2B201EDF11374816'],
    tokens: {
      // Worthless TestUSD standing in for USDT; 6 decimals like USDT on Polygon. It has a permit, but
      // real USDT on BNB does not, so checkout never uses it here (ADR 0005).
      USDT: { address: '0x0FC90b75D3bc437eD994Eb14D430D7BFB80ec577', decimals: 6 },
    },
  },
  'polygon-amoy': {
    id: 'polygon-amoy',
    chain: 'polygon',
    chainId: 80002,
    testnet: true,
    finality: 'finalized_tag',
    confirmQuorum: 1,
    tariff: standardTariff,
    checkoutGas: 'sponsored',
    sponsorLimits: standardSponsorLimits,
    wallet: { chainName: 'Polygon Amoy', nativeSymbol: 'POL', publicRpcUrl: 'https://polygon-amoy-bor-rpc.publicnode.com', explorer: 'https://amoy.polygonscan.com' },
    minPriorityFeeWei: 25_000_000_000n,
    // rpc-amoy.polygon.technology failed its TLS handshake on 2026-09-28; kept as a fallback.
    defaultRpcUrls: [
      'https://polygon-amoy-bor-rpc.publicnode.com',
      'https://polygon-amoy.drpc.org',
      'https://rpc-amoy.polygon.technology',
    ],
    // Version 2 (createMandateWithSig, ADR 0005) of 2026-10-02, contracts/deployments/polygon-amoy.json.
    // Version 1 (0x671c…32d0, block 48781737) is in contracts/deployments/v1/; its mandates are never
    // charged by this config (mandate.contract_address).
    mandates: '0xc69e66dc48ff14f9C40d48A18e78bbeE0bF9fdCF',
    startBlock: 49130299n,
    treasuries: ['0x40e2Ccc53eCc3C2f61E628A01031143774B0af20'],
    // Test payout key of 2026-10-01 (~/.loply/testnet.env, PAYOUT_ADDRESS).
    payouts: ['0x3039D4Cb7De36d92D7290A1C2B201EDF11374816'],
    tokens: {
      // TestUSD v2 with a USDT0-style permit (salt domain); domain read back on chain 2026-10-02.
      USDT: { address: '0x4d024Ca252c85eDC9512A2e33107cdd7abF307B2', decimals: 6, permit: { name: 'Loply Test USD (worthless)', version: '1', domain: 'salt' } },
    },
  },
}

const networkIds = Object.keys(catalog) as NetworkId[]

const envSchema = z.object({
  // Testnet and mainnet never run in one process: a mainnet address in a testnet config (or the
  // reverse) is exactly the mistake that sends real money somewhere nobody controls.
  LOPLY_NETWORK_MODE: z.enum(['testnet', 'mainnet']).default('testnet'),
  LOPLY_NETWORKS: z.string().default('polygon-amoy,bsc-testnet'),
})

export class NetworkConfigError extends Error {
  override name = 'NetworkConfigError'
}

/** `RPC_URLS_POLYGON_AMOY=https://a,https://b` overrides the defaults. URLs may embed API keys. */
function rpcEnvName(id: NetworkId) {
  return `RPC_URLS_${id.toUpperCase().replaceAll('-', '_')}`
}

export function loadNetworks(source: Record<string, string | undefined>): EvmNetwork[] {
  const parsed = envSchema.safeParse(source)
  if (!parsed.success) {
    throw new NetworkConfigError(
      `Invalid network settings: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
    )
  }
  const { LOPLY_NETWORK_MODE: mode, LOPLY_NETWORKS: list } = parsed.data
  const requested = [...new Set(list.split(',').map((s) => s.trim()).filter(Boolean))]
  if (requested.length === 0) throw new NetworkConfigError('LOPLY_NETWORKS is empty')

  return requested.map((raw) => {
    if (!networkIds.includes(raw as NetworkId)) {
      throw new NetworkConfigError(`Unknown network "${raw}". Known: ${networkIds.join(', ')}`)
    }
    const { defaultRpcUrls, ...entry } = catalog[raw as NetworkId]
    if (entry.testnet !== (mode === 'testnet')) {
      throw new NetworkConfigError(
        `Network "${entry.id}" is ${entry.testnet ? 'a testnet' : 'mainnet'} but LOPLY_NETWORK_MODE=${mode}`,
      )
    }
    const rpcUrls = parseRpcUrls(entry.id, source[rpcEnvName(entry.id)]) ?? defaultRpcUrls
    // With real money, no single node may decide that a payment is final.
    if (!entry.testnet && new Set(rpcUrls).size < 2) {
      throw new NetworkConfigError(`${rpcEnvName(entry.id)} must list at least two independent providers on mainnet`)
    }
    return validateNetwork({ ...entry, rpcUrls })
  })
}

function parseRpcUrls(id: NetworkId, value: string | undefined): string[] | undefined {
  if (value === undefined || value.trim() === '') return undefined
  const urls = value.split(',').map((s) => s.trim()).filter(Boolean)
  for (const url of urls) {
    let protocol = ''
    try {
      protocol = new URL(url).protocol
    } catch {
      // The value is never echoed: an RPC URL often carries a paid API key.
      throw new NetworkConfigError(`${rpcEnvName(id)} contains an invalid URL`)
    }
    if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback(url))) {
      throw new NetworkConfigError(`${rpcEnvName(id)} must use https (http only for localhost)`)
    }
  }
  return urls
}

function isLoopback(url: string) {
  const host = new URL(url).hostname
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
}

/** Rejects anything that would make amounts or addresses ambiguous. */
export function validateNetwork(network: EvmNetwork): EvmNetwork {
  const tokens: EvmNetwork['tokens'] = {}
  for (const [symbol, token] of Object.entries(network.tokens) as [TokenSymbol, TokenConfig][]) {
    if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
      throw new NetworkConfigError(`${network.id} ${symbol}: decimals must be an integer 0..36`)
    }
    tokens[symbol] = { ...token, address: checkedAddress(`${network.id} ${symbol}`, token.address) }
  }
  const t = network.tariff
  if (!Number.isInteger(t.commissionPpm) || t.commissionPpm < 0 || t.commissionPpm >= 1_000_000) {
    throw new NetworkConfigError(`${network.id}: commissionPpm must be an integer 0..999999`)
  }
  if (!Number.isInteger(t.transactionFeeCents) || t.transactionFeeCents < 0) {
    throw new NetworkConfigError(`${network.id}: transactionFeeCents must be a non-negative integer`)
  }
  if (!Number.isInteger(t.capMultiplierBps) || t.capMultiplierBps < 10_000 || t.capMultiplierBps > 50_000) {
    throw new NetworkConfigError(`${network.id}: capMultiplierBps must be 10000..50000, as in the contract`)
  }
  const l = network.sponsorLimits
  if (!Number.isInteger(l.perMerchantPerDay) || !Number.isInteger(l.perDay) || l.perMerchantPerDay < 0 || l.perDay < l.perMerchantPerDay || l.maxGrantWei < 0n) {
    throw new NetworkConfigError(`${network.id}: sponsorLimits must be integers, perDay >= perMerchantPerDay >= 0, maxGrantWei >= 0`)
  }
  return {
    ...network,
    mandates: network.mandates === null ? null : checkedAddress(`${network.id} mandates`, network.mandates),
    treasuries: network.treasuries.map((t, i) => checkedAddress(`${network.id} treasury ${i}`, t)),
    payouts: network.payouts.map((t, i) => checkedAddress(`${network.id} payout ${i}`, t)),
    tokens,
  }
}

function checkedAddress(label: string, value: string): Address {
  // strict: a mixed-case address must carry a valid EIP-55 checksum, which catches typos.
  if (!isAddress(value, { strict: true })) throw new NetworkConfigError(`${label}: invalid address`)
  if (/^0x0{40}$/i.test(value)) throw new NetworkConfigError(`${label}: zero address`)
  return getAddress(value)
}
