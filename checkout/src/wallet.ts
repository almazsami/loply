import { createWalletClient, custom, numberToHex, type Address, type EIP1193Provider, type Hex } from 'viem'

// The payer's wallet, through the standard browser interfaces only: EIP-6963 to find wallets,
// EIP-1193 to talk to them. No keys, no connection service in between (ADR 0009, decision 2).

export type FoundWallet = { name: string; icon: string | null; provider: EIP1193Provider }

type Announce = CustomEvent<{ info: { name: string; icon: string; rdns: string; uuid: string }; provider: EIP1193Provider }>

/** Wallets present in this browser (extensions, or the wallet whose in-app browser this is). */
export async function discoverWallets(waitMs = 400): Promise<FoundWallet[]> {
  const found = new Map<string, FoundWallet>()
  const onAnnounce = (e: Event) => {
    const { info, provider } = (e as Announce).detail
    // Icons are data: URIs by the standard; anything else is not shown (the page loads nothing foreign).
    found.set(info.rdns || info.uuid, { name: info.name, icon: info.icon?.startsWith('data:image/') ? info.icon : null, provider })
  }
  window.addEventListener('eip6963:announceProvider', onAnnounce)
  window.dispatchEvent(new Event('eip6963:requestProvider'))
  await new Promise((r) => setTimeout(r, waitMs))
  window.removeEventListener('eip6963:announceProvider', onAnnounce)
  if (found.size > 0) return [...found.values()]
  // Older in-app browsers inject only the legacy objects.
  const w = window as unknown as { ethereum?: EIP1193Provider; binancew3w?: { ethereum?: EIP1193Provider } }
  if (w.binancew3w?.ethereum) return [{ name: 'Binance Wallet', icon: null, provider: w.binancew3w.ethereum }]
  if (w.ethereum) return [{ name: 'Wallet', icon: null, provider: w.ethereum }]
  return []
}

export type ChainParams = { chainId: number; chainName: string; nativeSymbol: string; publicRpcUrl: string; explorer: string }

export class Wallet {
  private constructor(
    readonly provider: EIP1193Provider,
    readonly address: Address,
  ) {}

  static async connect(provider: EIP1193Provider) {
    const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as Address[]
    if (!accounts[0]) throw new Error('no account')
    return new Wallet(provider, accounts[0])
  }

  async chainId() {
    return Number(await this.provider.request({ method: 'eth_chainId' }))
  }

  /** Switches the wallet to the network, adding it first if the wallet does not know it (EIP-3085). */
  async ensureChain(c: ChainParams) {
    if ((await this.chainId()) === c.chainId) return
    try {
      await this.provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: numberToHex(c.chainId) }] })
    } catch (error) {
      if ((error as { code?: number }).code !== 4902) throw error
      await this.provider.request({
        method: 'wallet_addEthereumChain',
        params: [
          {
            chainId: numberToHex(c.chainId),
            chainName: c.chainName,
            nativeCurrency: { name: c.nativeSymbol, symbol: c.nativeSymbol, decimals: 18 },
            rpcUrls: [c.publicRpcUrl],
            blockExplorerUrls: [c.explorer],
          },
        ],
      })
    }
    if ((await this.chainId()) !== c.chainId) throw new Error('wrong chain')
  }

  private client(chainId: number) {
    return createWalletClient({
      account: this.address,
      chain: { id: chainId, name: String(chainId), nativeCurrency: { name: 'native', symbol: 'NATIVE', decimals: 18 }, rpcUrls: { default: { http: [] } } },
      transport: custom(this.provider),
    })
  }

  /** EIP-712 signature (eth_signTypedData_v4): free, nothing is sent anywhere by the wallet. */
  signTyped(chainId: number, data: { domain: Record<string, unknown>; types: Record<string, readonly { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> }) {
    return this.client(chainId).signTypedData(data as never) as Promise<Hex>
  }

  sendTx(chainId: number, tx: { to: Address; data: Hex }) {
    // chain: null - the wallet is already on the right network (ensureChain), viem need not check again.
    return this.client(chainId).sendTransaction({ to: tx.to, data: tx.data, chain: null } as never) as Promise<Hex>
  }

  /** Waits for the transaction through the wallet's own node; false if it reverted. */
  async waitTx(hash: Hex, timeoutMs = 5 * 60_000) {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
      const r = (await this.provider.request({ method: 'eth_getTransactionReceipt', params: [hash] }).catch(() => null)) as { status?: Hex } | null
      if (r?.status) return r.status === '0x1'
      await new Promise((res) => setTimeout(res, 2_000))
    }
    throw new Error('timeout')
  }
}

/** The wallet said no (EIP-1193 4001), as opposed to a failure. */
export function userRejected(error: unknown) {
  let e: unknown = error
  for (let i = 0; i < 6 && e; i++) {
    if ((e as { code?: number }).code === 4001) return true
    e = (e as { cause?: unknown }).cause
  }
  return false
}
