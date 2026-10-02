import { expect, test } from 'bun:test'

import { linkToken } from './api'
import { pageUrl, walletLinks } from './links'

test('wallet links carry exactly this page, encoded where the format asks', () => {
  const url = pageUrl({ origin: 'https://pay.loply.io', pathname: '/m/AbCdEf0123456789_-xy' })
  expect(url).toBe('https://pay.loply.io/m/AbCdEf0123456789_-xy')
  const [mm, trust, okx] = walletLinks(url)
  expect(mm!.url).toBe('https://link.metamask.io/dapp/pay.loply.io/m/AbCdEf0123456789_-xy')
  expect(trust!.url).toBe('https://link.trustwallet.com/open_url?coin_id=60&url=https%3A%2F%2Fpay.loply.io%2Fm%2FAbCdEf0123456789_-xy')
  expect(okx!.url).toBe('okx://wallet/dapp/url?dappUrl=https%3A%2F%2Fpay.loply.io%2Fm%2FAbCdEf0123456789_-xy')
})

test('the link token is read from /m/{token} only', () => {
  expect(linkToken('/m/AbCdEf0123456789_-xy')).toBe('AbCdEf0123456789_-xy')
  expect(linkToken('/m/AbCdEf0123456789_-xy/')).toBe('AbCdEf0123456789_-xy')
  expect(linkToken('/m/short')).toBeNull()
  expect(linkToken('/m/../etc')).toBeNull()
  expect(linkToken('/x/AbCdEf0123456789_-xy')).toBeNull()
})
