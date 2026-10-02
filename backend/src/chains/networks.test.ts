import { describe, expect, test } from 'bun:test'

import { loadNetworks, NetworkConfigError, validateNetwork, type EvmNetwork } from './networks'

describe('loadNetworks', () => {
  test('defaults to both testnets in testnet mode', () => {
    const nets = loadNetworks({})
    expect(nets.map((n) => [n.id, n.chainId])).toEqual([
      ['polygon-amoy', 80002],
      ['bsc-testnet', 97],
    ])
    expect(nets.every((n) => n.testnet)).toBe(true)
  })

  test('mainnet tokens carry the decimals from ADR 0004', () => {
    const [bsc, polygon] = loadNetworks({
      LOPLY_NETWORK_MODE: 'mainnet',
      LOPLY_NETWORKS: 'bsc,polygon',
      RPC_URLS_BSC: 'https://a.example,https://b.example',
    })
    expect(bsc!.tokens.USDT!.decimals).toBe(18)
    expect(bsc!.tokens.USDC).toBeUndefined()
    expect(polygon!.tokens.USDT!.decimals).toBe(6)
    expect(polygon!.tokens.USDC!.address).toBe('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359')
  })

  test('testnet contract, start block and treasury match the recorded deployments', async () => {
    for (const net of loadNetworks({})) {
      const file = new URL(`../../../contracts/deployments/${net.id}.json`, import.meta.url)
      const deployment = await Bun.file(file).json()
      expect(net.mandates).toBe(deployment.mandates)
      expect(net.startBlock).toBe(BigInt(deployment.scanFromBlock))
      expect(net.treasuries).toEqual([deployment.treasury])
    }
  })

  test('mainnet needs two independent providers, testnet may run on one', () => {
    const [polygon] = loadNetworks({ LOPLY_NETWORK_MODE: 'mainnet', LOPLY_NETWORKS: 'polygon' })
    expect(new Set(polygon!.rpcUrls).size).toBeGreaterThanOrEqual(2)
    expect(polygon!.confirmQuorum).toBe(2)
    // BSC has no second free provider for logs: mainnet refuses to start until one is configured.
    expect(() => loadNetworks({ LOPLY_NETWORK_MODE: 'mainnet', LOPLY_NETWORKS: 'bsc' })).toThrow('at least two')
    const [bsc] = loadNetworks({ LOPLY_NETWORK_MODE: 'mainnet', LOPLY_NETWORKS: 'bsc', RPC_URLS_BSC: 'https://a.example,https://b.example' })
    expect(bsc!.confirmQuorum).toBe(2)
    expect(() =>
      loadNetworks({ LOPLY_NETWORK_MODE: 'mainnet', LOPLY_NETWORKS: 'bsc', RPC_URLS_BSC: 'https://a.example,https://a.example' }),
    ).toThrow('at least two independent providers')
    expect(loadNetworks({ LOPLY_NETWORKS: 'bsc-testnet', RPC_URLS_BSC_TESTNET: 'https://a.example' })).toHaveLength(1)
  })

  test('rejects an unknown network', () => {
    expect(() => loadNetworks({ LOPLY_NETWORKS: 'ethereum' })).toThrow(NetworkConfigError)
  })

  test('refuses a mainnet network in testnet mode', () => {
    expect(() => loadNetworks({ LOPLY_NETWORKS: 'polygon-amoy,bsc' })).toThrow('LOPLY_NETWORK_MODE=testnet')
  })

  test('refuses a testnet network in mainnet mode', () => {
    expect(() => loadNetworks({ LOPLY_NETWORK_MODE: 'mainnet', LOPLY_NETWORKS: 'polygon-amoy' })).toThrow(
      'LOPLY_NETWORK_MODE=mainnet',
    )
  })

  test('RPC override replaces defaults', () => {
    const [amoy] = loadNetworks({
      LOPLY_NETWORKS: 'polygon-amoy',
      RPC_URLS_POLYGON_AMOY: 'https://a.example, http://127.0.0.1:8545',
    })
    expect(amoy!.rpcUrls).toEqual(['https://a.example', 'http://127.0.0.1:8545'])
  })

  test('plain http to a remote RPC is refused', () => {
    expect(() =>
      loadNetworks({ LOPLY_NETWORKS: 'polygon-amoy', RPC_URLS_POLYGON_AMOY: 'http://rpc.example' }),
    ).toThrow('https')
  })

  test('a bad RPC URL is reported without echoing it (it may hold an API key)', () => {
    const secret = 'https//key-SECRET123@broken'
    let message = ''
    try {
      loadNetworks({ LOPLY_NETWORKS: 'polygon-amoy', RPC_URLS_POLYGON_AMOY: secret })
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('RPC_URLS_POLYGON_AMOY')
    expect(message).not.toContain('SECRET123')
  })
})

describe('validateNetwork', () => {
  const base: EvmNetwork = {
    id: 'polygon-amoy',
    chain: 'polygon',
    chainId: 80002,
    testnet: true,
    finality: 'finalized_tag',
    confirmQuorum: 1,
    rpcUrls: ['https://x.example'],
    mandates: null,
    startBlock: null,
    treasuries: [],
    payouts: [],
    tokens: {},
    tariff: { commissionPpm: 5_000, transactionFeeCents: 10, capMultiplierBps: 20_000 },
    checkoutGas: 'sponsored',
    sponsorLimits: { perMerchantPerDay: 200, perDay: 2_000, maxGrantWei: 1n },
    wallet: { chainName: 'Polygon Amoy', nativeSymbol: 'POL', publicRpcUrl: 'https://polygon-amoy-bor-rpc.publicnode.com', explorer: 'https://amoy.polygonscan.com' },
  }
  const usdt = '0xc2132D05D31c914a87C6611C10748AEb04B58e8F' as const

  test('accepts a checksummed token', () => {
    expect(validateNetwork({ ...base, tokens: { USDT: { address: usdt, decimals: 6 } } }).tokens.USDT!.address).toBe(usdt)
  })

  test('rejects a mistyped address with a broken checksum', () => {
    const typo = '0xc2132D05D31c914a87C6611C10748AEb04B58e8f' as const // last char lower-cased
    expect(() => validateNetwork({ ...base, tokens: { USDT: { address: typo, decimals: 6 } } })).toThrow('invalid address')
  })

  test('rejects the zero address', () => {
    expect(() => validateNetwork({ ...base, mandates: '0x0000000000000000000000000000000000000000' })).toThrow('zero')
  })

  test.each([-1, 6.5, 37, Number.NaN])('rejects decimals=%p', (decimals) => {
    expect(() => validateNetwork({ ...base, tokens: { USDT: { address: usdt, decimals } } })).toThrow('decimals')
  })

  test('rejects a tariff the contract or integer money cannot honour', () => {
    const t = base.tariff
    expect(() => validateNetwork({ ...base, tariff: { ...t, commissionPpm: 0.5 } })).toThrow('commissionPpm')
    expect(() => validateNetwork({ ...base, tariff: { ...t, commissionPpm: 1_000_000 } })).toThrow('commissionPpm')
    expect(() => validateNetwork({ ...base, tariff: { ...t, transactionFeeCents: -1 } })).toThrow('transactionFeeCents')
    expect(() => validateNetwork({ ...base, tariff: { ...t, capMultiplierBps: 9_999 } })).toThrow('capMultiplierBps')
    expect(() => validateNetwork({ ...base, tariff: { ...t, capMultiplierBps: 50_001 } })).toThrow('capMultiplierBps')
  })
})
