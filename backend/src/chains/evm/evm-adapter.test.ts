import { expect, test } from 'bun:test'

import type { PublicClient } from 'viem'

import { validateNetwork, type EvmNetwork } from '../networks'
import { createEvmAdapter } from './evm-adapter'

const mandates = '0x5FbDB2315678afecb367f032d93F642f64180aa3' as const
const network: EvmNetwork = validateNetwork({
  id: 'polygon-amoy',
  chain: 'polygon',
  chainId: 80002,
  testnet: true,
  finality: 'finalized_tag',
  confirmQuorum: 1,
  rpcUrls: ['http://127.0.0.1:1'],
  mandates,
  startBlock: null,
  treasuries: [],
  payouts: [],
  tokens: {},
  tariff: { commissionPpm: 5_000, transactionFeeCents: 10, capMultiplierBps: 20_000 },
  checkoutGas: 'sponsored',
  sponsorLimits: { perMerchantPerDay: 200, perDay: 2_000, maxGrantWei: 1n },
  wallet: { chainName: 'Polygon Amoy', nativeSymbol: 'POL', publicRpcUrl: 'https://polygon-amoy-bor-rpc.publicnode.com', explorer: 'https://amoy.polygonscan.com' },
})

/** A node that answers previewCharge with whatever the test says. */
function nodeAnswering(answer: readonly [boolean, number]) {
  return {
    getChainId: async () => 80002,
    getBlockNumber: async () => 1n,
    readContract: async () => answer,
  } as unknown as PublicClient
}

const req = { mandate: `polygon-amoy:${mandates}:1`, amount: 1n, chargeRef: 'c' }

test('ok=true with a failure reason is never reported as ok', async () => {
  const [result] = await createEvmAdapter(network, nodeAnswering([true, 3])).previewCharges([req])
  expect(result).toMatchObject({ ok: false, reason: 'Unknown' })
})

test('ok=false with reason None is not ok either', async () => {
  const [result] = await createEvmAdapter(network, nodeAnswering([false, 0])).previewCharges([req])
  expect(result).toMatchObject({ ok: false, reason: 'Unknown' })
})

test('a reason code the backend does not know maps to Unknown', async () => {
  const [result] = await createEvmAdapter(network, nodeAnswering([false, 99])).previewCharges([req])
  expect(result).toMatchObject({ ok: false, reason: 'Unknown' })
})

test('an empty batch makes no calls', async () => {
  expect(await createEvmAdapter(network, {} as PublicClient).previewCharges([])).toEqual([])
})

test('a call that fails after the chain check is ChainUnavailable, never ok', async () => {
  const flaky = {
    getChainId: async () => 80002,
    getBlockNumber: async () => 1n,
    readContract: async () => {
      throw new Error('upstream timeout')
    },
  } as unknown as PublicClient
  const [result] = await createEvmAdapter(network, flaky).previewCharges([req])
  expect(result).toMatchObject({ ok: false, reason: 'ChainUnavailable' })
})
