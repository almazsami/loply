// Test-only: a throwaway anvil node with the real, freshly compiled LoplyMandates deployed on it.
import { spawn, type ChildProcess } from 'node:child_process'
import { resolve } from 'node:path'

import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  defineChain,
  http,
  getAddress,
  type Abi,
  type Address,
  type Hex,
} from 'viem'
import { mnemonicToAccount } from 'viem/accounts'

const contractsOut = resolve(import.meta.dir, '../../../../contracts/out')

// Anvil's public development mnemonic. Its keys are known to everyone and hold nothing anywhere.
const devMnemonic = 'test test test test test test test test test test test junk'
export const accounts = {
  admin: mnemonicToAccount(devMnemonic, { addressIndex: 0 }),
  keeper: mnemonicToAccount(devMnemonic, { addressIndex: 1 }),
  guardian: mnemonicToAccount(devMnemonic, { addressIndex: 2 }),
  treasury: mnemonicToAccount(devMnemonic, { addressIndex: 3 }),
  payer: mnemonicToAccount(devMnemonic, { addressIndex: 4 }),
}

export async function artifact(file: string, name: string): Promise<{ abi: Abi; bytecode: Hex }> {
  const json = await Bun.file(resolve(contractsOut, file, `${name}.json`)).json()
  return { abi: json.abi, bytecode: json.bytecode.object }
}

export async function startAnvil(chainId: number) {
  const port = 20_000 + Math.floor(Math.random() * 40_000)
  const url = `http://127.0.0.1:${port}`
  // One slot per epoch: anvil then tags `finalized` two blocks behind the head, like a fast-finality
  // chain, so tests can finalize a block by mining two more.
  const args = ['--port', String(port), '--chain-id', String(chainId), '--slots-in-an-epoch', '1', '--silent']
  const proc: ChildProcess = spawn('anvil', args, {
    stdio: 'ignore',
  })
  const publicClient = createPublicClient({ transport: http(url) })
  for (let i = 0; i < 100; i += 1) {
    try {
      await publicClient.getChainId()
      break
    } catch {
      if (i === 99) throw new Error('anvil did not start; is Foundry installed?')
      await Bun.sleep(100)
    }
  }
  const chain = defineChain({
    id: chainId,
    name: 'anvil',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  })
  const testClient = createTestClient({ mode: 'anvil', chain, transport: http(url) })
  const wallet = (account: (typeof accounts)[keyof typeof accounts]) =>
    createWalletClient({ account, chain, transport: http(url) })

  async function send(hash: Promise<Hex>) {
    const receipt = await publicClient.waitForTransactionReceipt({ hash: await hash })
    if (receipt.status !== 'success') throw new Error('transaction reverted')
    return receipt
  }

  async function deploy(abi: Abi, bytecode: Hex, args: unknown[], from = accounts.admin): Promise<Address> {
    const receipt = await send(wallet(from).deployContract({ abi, bytecode, args }))
    return getAddress(receipt.contractAddress!)
  }

  return {
    url,
    publicClient,
    testClient,
    wallet,
    send,
    deploy,
    stop: () => proc.kill('SIGKILL'),
  }
}
