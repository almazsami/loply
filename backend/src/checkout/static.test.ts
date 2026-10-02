import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createApp } from '../app'

// The checkout page is served with its own strict rules; everything else keeps the defaults.
const dir = mkdtempSync(join(tmpdir(), 'loply-page-'))
mkdirSync(join(dir, 'assets'))
writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Loply</title>')
writeFileSync(join(dir, 'assets', 'main.js'), 'console.log(1)')
writeFileSync(join(dir, 'secret.txt'), 'nope')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const app = createApp({ prisma: { $queryRaw: (async () => [1]) as never }, checkoutPage: { dir } })

test('every link gets the page, framed only by Telegram Web, own scripts only', async () => {
  const res = await app.request('/m/AbCdEf0123456789xyz')
  expect(res.status).toBe(200)
  expect(await res.text()).toContain('<title>Loply</title>')
  const csp = res.headers.get('content-security-policy')!
  expect(csp).toContain("script-src 'self' https://telegram.org")
  expect(csp).toContain("connect-src 'self'")
  expect(csp).toContain('frame-ancestors https://web.telegram.org')
  expect(res.headers.get('x-frame-options')).toBeNull()
  expect(res.headers.get('cache-control')).toBe('no-store')
})

test('assets: known files only, nothing outside the folder', async () => {
  const js = await app.request('/m/assets/main.js')
  expect(js.status).toBe(200)
  expect(js.headers.get('content-type')).toContain('text/javascript')
  expect((await app.request('/m/assets/..%2Fsecret.txt')).status).toBe(404)
  expect((await app.request('/m/assets/secret.txt')).status).toBe(404)
  expect((await app.request('/m/assets/missing.js')).status).toBe(404)
})

test('the rest of the server keeps its default headers', async () => {
  const res = await app.request('/health')
  expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
})
