import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'

/**
 * Serves the built checkout page (checkout/ → checkout/dist) at /m/{token}: one HTML file for
 * every link, assets under /m/assets/. Strict rules for a page that asks for signatures: own
 * scripts only (plus Telegram's Mini App script), requests to this server only, framed only by
 * Telegram Web.
 */
const csp = [
  "default-src 'none'",
  "script-src 'self' https://telegram.org",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  'frame-ancestors https://web.telegram.org',
].join('; ')

const types: Record<string, string> = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon' }

export function createCheckoutPage(opts: { dir: string }) {
  const html = readFileSync(resolve(opts.dir, 'index.html'), 'utf8')
  const page = new Hono()
  page.use(secureHeaders({ contentSecurityPolicy: undefined, xFrameOptions: false, referrerPolicy: 'no-referrer' }))
  page.use(async (c, next) => {
    await next()
    c.header('Content-Security-Policy', csp)
  })
  page.get('/assets/:file', async (c) => {
    const name = c.req.param('file')
    // Flat directory, known extensions: no path ever leaves it.
    const ext = name.split('.').pop() ?? ''
    if (!/^[A-Za-z0-9._-]+$/.test(name) || name.startsWith('.') || !types[ext]) return c.notFound()
    const file = Bun.file(resolve(opts.dir, 'assets', name))
    if (!(await file.exists())) return c.notFound()
    return new Response(file, { headers: { 'Content-Type': types[ext]!, 'Cache-Control': 'public, max-age=300' } })
  })
  page.get('/:token', (c) => {
    c.header('Cache-Control', 'no-store')
    return c.html(html)
  })
  return page
}
