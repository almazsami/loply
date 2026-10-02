// "Open in wallet" links (ADR 0009, decision 2). Formats from each wallet's own documentation,
// checked 2026-10-02:
// - MetaMask: https://link.metamask.io/dapp/{url} (docs.metamask.io/metamask-connect/supported-platforms)
// - Trust Wallet: https://link.trustwallet.com/open_url?coin_id=60&url={url}
//   (developer.trustwallet.com/developer/develop-for-trust/deeplinking); its dapp browser is
//   documented as absent on iOS since 2021.
// - OKX Wallet: okx://wallet/dapp/url?dappUrl={encoded url} (OKX Web3 docs, via search; not opened).
// Binance Wallet: no documented link format found - the page tells the payer to paste the link.

export type WalletLink = { name: string; url: string }

/** The page address without Telegram's #tgWebAppData fragment or any query. */
export function pageUrl(loc: { origin: string; pathname: string }) {
  return `${loc.origin}${loc.pathname}`
}

export function walletLinks(url: string): WalletLink[] {
  const u = new URL(url)
  return [
    { name: 'MetaMask', url: `https://link.metamask.io/dapp/${u.host}${u.pathname}` },
    { name: 'Trust Wallet', url: `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(url)}` },
    { name: 'OKX Wallet', url: `okx://wallet/dapp/url?dappUrl=${encodeURIComponent(url)}` },
  ]
}
