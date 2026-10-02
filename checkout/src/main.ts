import { encodeFunctionData, maxUint256, parseAbi } from 'viem'

import { api, ApiError, linkToken, type Check, type Offer, type Page } from './api'
import { t } from './i18n'
import { pageUrl, walletLinks } from './links'
import { discoverWallets, userRejected, Wallet, type FoundWallet } from './wallet'

// The payer's checkout page (docs/specs/checkout.md). Everything that decides about money happens
// on the server and on chain; this page shows, asks the wallet to sign, and reports.

const abi = parseAbi([
  'function approve(address spender, uint256 value) returns (bool)',
  'function createMandate(address token, uint256 price, uint256 capPerPeriod, uint32 period, uint16 maxCycles, uint40 expiry, bytes32 checkoutRef) returns (uint256)',
  'function cancelByPayer(uint256 mandateId)',
])
const mandateTypes = {
  MandateAuthorization: [
    { name: 'payer', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'price', type: 'uint256' },
    { name: 'capPerPeriod', type: 'uint256' },
    { name: 'period', type: 'uint32' },
    { name: 'maxCycles', type: 'uint16' },
    { name: 'expiry', type: 'uint40' },
    { name: 'checkoutRef', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const
const permitTypes = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const
/** Our signatures live 20 minutes; the server accepts at most 30 (ADR 0005, review #2). */
const signatureTtlSeconds = 20 * 60

// ------------------------------------------------------------------ tiny DOM helper

type Child = Node | string | null | undefined | false
function h(tag: string, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v as EventListener)
    else if (k === 'class') el.className = String(v)
    else el.setAttribute(k, String(v))
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(typeof c === 'string' ? document.createTextNode(c) : c)
  return el
}
const app = document.getElementById('app')!
function render(...cards: Child[]) {
  app.replaceChildren(
    h('header', { class: 'brand' }, h('img', { src: '/m/assets/elephant.svg', alt: '' }), t.poweredBy),
    ...cards.filter((c): c is Node => c instanceof Node),
  )
}
const card = (...c: Child[]) => h('section', { class: 'card' }, ...c)
const notice = (text: string, kind: '' | 'bad' | 'ok' = '') => h('div', { class: `notice ${kind}` }, text)
const spinner = (text: string) => h('p', {}, h('span', { class: 'spinner' }), text)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function errorText(error: unknown) {
  if (userRejected(error)) return t.userRejected
  if (error instanceof ApiError) return t.refusals[error.code] ?? error.message
  return t.genericError
}

// ------------------------------------------------------------------ Telegram Mini App

type TelegramWebApp = { ready(): void; expand(): void; openLink(url: string): void }
let telegram: TelegramWebApp | null = null
async function loadTelegram() {
  if (!location.hash.includes('tgWebAppData')) return
  await new Promise<void>((resolve) => {
    const s = document.createElement('script')
    s.src = 'https://telegram.org/js/telegram-web-app.js'
    s.onload = () => resolve()
    s.onerror = () => resolve()
    document.head.append(s)
  })
  telegram = (window as unknown as { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp ?? null
  telegram?.ready()
  telegram?.expand()
}
function openExternal(url: string) {
  // Inside Telegram an https link must leave through openLink; wallet schemes go straight.
  if (telegram && url.startsWith('https://')) telegram.openLink(url)
  else location.href = url
}

// ------------------------------------------------------------------ state

const token = linkToken()
const server = token ? api(token) : null
let page: Page
let wallet: Wallet | null = null
let checks = new Map<string, Check>()
let chosen: Offer | null = null
const key = (o: Offer) => `${o.network}:${o.token}`

async function main() {
  await loadTelegram()
  if (!server) return render(card(h('p', {}, t.notFound)))
  render(card(spinner(t.loading)))
  try {
    page = await server.page()
  } catch {
    return render(card(h('p', {}, t.notFound)))
  }
  show()
}

function show() {
  if (page.region_blocked && page.status === 'pending') return render(summary(), card(notice(t.regionBlocked, 'bad')))
  if (page.status === 'pending') return showPending()
  if (['active', 'overdue', 'blocked'].includes(page.status)) return showSubscription()
  if (page.status === 'cancelled') return render(summary(), subscriptionCard(), card(notice(t.cancelled, 'ok')))
  if (page.status === 'exhausted') return render(summary(), subscriptionCard(), card(notice(t.exhaustedText)))
  return render(summary(), card(notice(t.expiredText, 'bad')))
}

// ------------------------------------------------------------------ what is being bought

function summary() {
  const p = page.plan
  const every = (t.every as Record<string, string>)[p.period] ?? t.every.custom
  const o = chosen ?? page.offers[0]
  const rows = h('ul', { class: 'rows' })
  if (o?.breakdown) {
    rows.append(
      h('li', {}, h('span', {}, t.breakdownPrice), h('span', {}, `${o.breakdown.price} ${o.token}`)),
      h('li', {}, h('span', {}, t.breakdownCommission), h('span', {}, `${o.breakdown.commission} ${o.token}`)),
      h('li', {}, h('span', {}, t.breakdownFee), h('span', {}, `${o.breakdown.transaction_fee} ${o.token}`)),
    )
  }
  rows.append(h('li', {}, h('span', {}, p.max_charges ? t.chargesLimited(p.max_charges) : t.chargesUnlimited), h('span', {}, '')))
  return card(
    h('div', { class: 'muted' }, page.merchant.name),
    h('h1', {}, p.name),
    h('div', { class: 'price' }, o ? `${o.customer_pays} ${o.token} ` : `$${p.price} `, h('small', {}, every)),
    rows,
    page.status === 'pending' && o ? h('p', { class: 'muted' }, t.firstNow, ' ', t.capWords(o.cap, o.token)) : null,
  )
}

// ------------------------------------------------------------------ signing up

function networkPicker() {
  if (page.offers.length < 2 || page.network_fixed) return null
  const list = h('div', { class: 'options' })
  for (const o of page.offers) {
    const c = checks.get(key(o))
    list.append(
      h(
        'button',
        { class: `option ${chosen && key(chosen) === key(o) ? 'selected' : ''}`, onClick: () => ((chosen = o), showPending()), disabled: !o.available },
        h('span', {}, `${o.token} · ${o.wallet.chainName}`),
        h('span', { class: 'tag' }, c ? `${c.balance} ${o.token}` : o.gas === 'sponsored' ? t.noGas : t.ownGas),
      ),
    )
  }
  return h('div', {}, h('h2', {}, t.chooseNetwork), list)
}

async function showPending() {
  // Before the wallet is known: no network fee for the payer first (ADR 0009, decision 1).
  chosen ??= page.offers.find((o) => o.gas === 'sponsored' && o.available) ?? page.offers[0] ?? null
  if (!wallet) return render(summary(), card(networkPicker(), await connectArea()))
  const o = chosen!
  const c = checks.get(key(o))
  const body = card(networkPicker(), h('p', { class: 'muted' }, `${t.wallet}: `, h('code', {}, wallet.address)))
  if (!c) {
    body.append(spinner(t.loading))
    render(summary(), body)
    await runChecks()
    return showPending()
  }
  body.append(h('ul', { class: 'rows' }, h('li', {}, h('span', {}, t.balance), h('span', {}, `${c.balance} ${o.token}`))))
  for (const p of c.problems) body.append(notice(problemText(p, o, c), 'bad'))
  if ((await wallet.chainId().catch(() => 0)) !== o.chain_id) {
    body.append(h('button', { class: 'secondary', onClick: () => act(() => wallet!.ensureChain({ chainId: o.chain_id, ...o.wallet }).then(showPending)) }, t.switchNetwork(o.wallet.chainName)))
  }
  if (c.gas_grant === 'available') body.append(h('button', { class: 'accent', onClick: () => act(() => getGas(o)) }, t.getGas(o.wallet.nativeSymbol)))
  if (c.gas_grant === 'used') body.append(notice(t.gasUsed))
  body.append(h('button', { disabled: !c.ready, onClick: () => act(() => subscribe(o, c)) }, t.subscribe))
  body.append(h('button', { class: 'link', onClick: () => ((checks = new Map()), showPending()) }, t.refresh))
  render(summary(), body)
}

function problemText(p: string, o: Offer, c: Check) {
  if (p === 'insufficient_balance') return (t.problems.insufficient_balance as (a: string, b: string, c: string) => string)(c.customer_pays, c.balance, o.token)
  if (p === 'insufficient_gas') return (t.problems.insufficient_gas as (s: string) => string)(o.wallet.nativeSymbol)
  if (p.startsWith('simulation_failed')) return t.problems.simulation_failed as string
  return (t.problems[p] as string | undefined) ?? p
}

async function connectArea() {
  const area = h('div', {})
  const found = await discoverWallets()
  for (const w of found) {
    area.append(h('button', { onClick: () => act(() => connect(w)) }, h('span', { class: 'wallet' }, w.icon ? h('img', { src: w.icon, alt: '' }) : null, t.connectWith(w.name))))
  }
  if (found.length === 0) {
    area.append(h('p', { class: 'muted' }, t.noWalletHere))
    for (const l of walletLinks(pageUrl(location))) area.append(h('button', { class: 'secondary', onClick: () => openExternal(l.url) }, t.openIn(l.name)))
    area.append(h('p', { class: 'muted' }, t.binanceHint))
    // Installed a wallet after opening the link: look again without reloading.
    area.append(h('button', { class: 'link', onClick: () => act(showPending) }, t.refresh))
  } else if (!/Mobi|Android/i.test(navigator.userAgent)) {
    area.append(h('p', { class: 'muted' }, t.desktopHint))
  }
  const copy = h('button', { class: 'secondary' }, t.copyLink)
  copy.addEventListener('click', async () => {
    await navigator.clipboard?.writeText(pageUrl(location)).catch(() => undefined)
    copy.textContent = t.copied
  })
  area.append(copy, h('button', { class: 'link', onClick: showExchangeHelp }, t.fromExchange))
  return area
}

function showExchangeHelp() {
  render(summary(), card(h('h2', {}, t.exchangeTitle), h('p', {}, t.exchangeText), h('button', { class: 'secondary', onClick: show }, t.back)))
}

async function connect(w: FoundWallet) {
  wallet = await Wallet.connect(w.provider)
  checks = new Map()
  await showPending()
}

/** Checks every offer for this wallet and picks the one that works: no fee first (ADR 0009). */
async function runChecks() {
  const results = await Promise.all(page.offers.map((o) => server!.check({ network: o.network, token: o.token, payer: wallet!.address }).then((c) => [o, c] as const).catch(() => null)))
  for (const r of results) if (r) checks.set(key(r[0]), r[1])
  if (page.network_fixed || page.offers.length < 2) return
  const rank = (o: Offer) => {
    const c = checks.get(key(o))
    if (!c) return 9
    if (c.ready) return o.gas === 'sponsored' ? 0 : 1
    return c.problems.includes('insufficient_balance') ? 4 : o.gas === 'sponsored' ? 2 : 3
  }
  chosen = [...page.offers].sort((a, b) => rank(a) - rank(b))[0] ?? chosen
}

async function getGas(o: Offer) {
  render(summary(), card(spinner(t.gasSending)))
  await server!.gas({ network: o.network, token: o.token, payer: wallet!.address })
  for (let i = 0; i < 60; i++) {
    await sleep(3_000)
    const c = await server!.check({ network: o.network, token: o.token, payer: wallet!.address })
    if (!c.problems.includes('insufficient_gas')) break
  }
  checks = new Map()
  await showPending()
}

async function subscribe(o: Offer, c: Check) {
  const w = wallet!
  await w.ensureChain({ chainId: o.chain_id, ...o.wallet })
  const terms = o.sign.terms
  if (c.path === 'sponsored') {
    // ADR 0005: two free signatures; we send the transaction and pay for it.
    const deadline = Math.floor(Date.now() / 1000) + signatureTtlSeconds
    let permit = null
    if (o.sign.permit && c.permit_nonce !== null) {
      render(summary(), card(spinner(t.stepPermit)))
      const sig = await w.signTyped(o.chain_id, {
        domain: o.sign.permit,
        types: permitTypes,
        primaryType: 'Permit',
        message: { owner: w.address, spender: o.contract, value: maxUint256, nonce: BigInt(c.permit_nonce), deadline: BigInt(deadline) },
      })
      permit = { value: maxUint256.toString(), deadline, v: Number(BigInt(`0x${sig.slice(130, 132)}`)), r: sig.slice(0, 66), s: `0x${sig.slice(66, 130)}` }
    }
    render(summary(), card(spinner(t.stepMandate)))
    const signature = await w.signTyped(o.chain_id, {
      domain: o.sign.domain,
      types: mandateTypes,
      primaryType: 'MandateAuthorization',
      message: {
        payer: w.address,
        token: terms.token,
        price: BigInt(terms.price),
        capPerPeriod: BigInt(terms.capPerPeriod),
        period: terms.period,
        maxCycles: terms.maxCycles,
        expiry: terms.expiry,
        checkoutRef: terms.checkoutRef,
        nonce: BigInt(c.mandate_nonce),
        deadline: BigInt(deadline),
      },
    })
    await server!.sponsor({ network: o.network, token: o.token, payer: w.address, expiry: terms.expiry, nonce: c.mandate_nonce, deadline, signature, permit })
    render(summary(), card(spinner(t.stepSent)))
  } else {
    if (c.needs_approve) {
      render(summary(), card(spinner(t.stepApprove)))
      const hash = await w.sendTx(o.chain_id, { to: terms.token, data: encodeFunctionData({ abi, functionName: 'approve', args: [o.contract, maxUint256] }) })
      render(summary(), card(spinner(t.stepWaitTx)))
      if (!(await w.waitTx(hash))) throw new Error('approve reverted')
    }
    render(summary(), card(spinner(t.stepCreate)))
    const hash = await w.sendTx(o.chain_id, {
      to: o.contract,
      data: encodeFunctionData({
        abi,
        functionName: 'createMandate',
        args: [terms.token, BigInt(terms.price), BigInt(terms.capPerPeriod), terms.period, terms.maxCycles, terms.expiry, terms.checkoutRef],
      }),
    })
    render(summary(), card(spinner(t.stepWaitTx)))
    if (!(await w.waitTx(hash))) throw new Error('createMandate reverted')
  }
  await waitActive()
}

/** The subscription is ours once the server bound the final on-chain mandate (confirmation service). */
async function waitActive() {
  render(summary(), card(spinner(t.stepActivate)))
  for (let i = 0; i < 200; i++) {
    page = await server!.page()
    if (page.status !== 'pending') break
    if (page.sponsored?.status === 'rejected' || page.sponsored?.status === 'reverted') {
      checks = new Map()
      await showPending()
      return void app.prepend(notice(t.genericError, 'bad'))
    }
    await sleep(3_000)
  }
  if (page.status === 'active') {
    return render(
      summary(),
      card(notice(t.done, 'ok'), page.success_url ? h('a', { class: 'button', href: page.success_url, rel: 'noopener' }, t.returnToMerchant) : null),
      subscriptionCard(),
    )
  }
  show()
}

// ------------------------------------------------------------------ the subscription

function subscriptionCard() {
  const s = page.subscription
  if (!s) return null
  const rows = h(
    'ul',
    { class: 'rows' },
    h('li', {}, h('span', {}, t.status[page.status] ?? page.status), h('span', {}, s.payer ?? '')),
    h('li', {}, h('span', {}, t.network), h('span', {}, `${s.token} · ${s.wallet?.chainName ?? s.network}`)),
    s.next_charge_at ? h('li', {}, h('span', {}, t.nextCharge), h('span', {}, new Date(s.next_charge_at).toLocaleDateString())) : null,
  )
  const history = h('ul', { class: 'rows' })
  for (const c of s.charges) {
    const when = c.charged_at ? new Date(c.charged_at).toLocaleDateString() : ''
    const link = c.tx_hash && s.wallet ? h('a', { href: `${s.wallet.explorer}/tx/${c.tx_hash}`, target: '_blank', rel: 'noopener noreferrer' }, `${c.amount} ${s.token}`) : `${c.amount} ${s.token}`
    history.append(h('li', {}, h('span', {}, when), h('span', {}, link)))
  }
  return card(rows, h('h2', { class: 'mt' }, t.history), s.charges.length ? history : h('p', { class: 'muted' }, t.noCharges))
}

function showSubscription() {
  render(summary(), subscriptionCard(), card(h('button', { class: 'secondary', onClick: showCancel }, t.cancel)))
}

function showCancel() {
  const suffix = h('input', { maxlength: '6', autocomplete: 'off', spellcheck: 'false', 'aria-label': t.suffixPrompt }) as HTMLInputElement
  render(
    summary(),
    card(
      h('h2', {}, t.cancelTitle),
      h('button', { onClick: () => act(cancelBySignature) }, t.cancelBySignature),
      h('p', { class: 'muted mt' }, t.suffixPrompt),
      suffix,
      h('button', { class: 'secondary', onClick: () => act(() => cancelWith({ address_suffix: suffix.value.trim() })) }, t.confirmCancel),
      h('button', { class: 'link', onClick: show }, t.back),
    ),
  )
}

async function cancelBySignature() {
  if (!wallet) {
    const found = await discoverWallets()
    if (found.length === 0) return render(summary(), card(await connectArea()))
    wallet = await Wallet.connect(found[0]!.provider)
  }
  const s = page.subscription!
  if (s.chain_id && s.wallet) await wallet.ensureChain({ chainId: s.chain_id, ...s.wallet })
  const c = await server!.cancelChallenge()
  const signature = await wallet.signTyped(Number(c.domain.chainId), { ...c, message: { ...c.message, expires: BigInt(c.message.expires!) } })
  await cancelWith({ nonce: c.message.nonce, signature })
}

async function cancelWith(body: unknown) {
  await server!.cancel(body)
  page = await server!.page()
  const s = page.subscription
  const revoke =
    s?.contract && s.chain_mandate_id && s.chain_id && s.wallet
      ? h(
          'div',
          {},
          h('p', { class: 'muted' }, t.revokeHint(s.wallet.nativeSymbol)),
          h('button', { class: 'secondary', onClick: () => act(() => revokeOnChain()) }, t.revoke),
        )
      : null
  render(summary(), card(notice(t.cancelled, 'ok'), revoke))
}

/** checkout §6 step 2: offered, not required; costs the payer gas, needs no trust in us. */
async function revokeOnChain() {
  const s = page.subscription!
  if (!wallet) {
    const [first] = await discoverWallets()
    if (!first) return
    wallet = await Wallet.connect(first.provider)
  }
  await wallet.ensureChain({ chainId: s.chain_id!, ...s.wallet! })
  const hash = await wallet.sendTx(s.chain_id!, { to: s.contract!, data: encodeFunctionData({ abi, functionName: 'cancelByPayer', args: [BigInt(s.chain_mandate_id!)] }) })
  render(summary(), card(spinner(t.stepWaitTx)))
  if (!(await wallet.waitTx(hash))) throw new Error('cancelByPayer reverted')
  render(summary(), card(notice(t.revoked, 'ok')))
}

// ------------------------------------------------------------------ errors

async function act(fn: () => Promise<unknown>) {
  try {
    await fn()
  } catch (error) {
    // Our words only: a wallet or node message may carry anything.
    const message = errorText(error)
    if (page?.status === 'pending' && wallet) {
      checks = new Map()
      await showPending()
    } else show()
    app.insertBefore(notice(message, 'bad'), app.children[1] ?? null)
  }
}

void main()

