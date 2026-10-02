import { describe, expect, test } from 'bun:test'

import { isPrivateAddress, sendSigned, signatureHeader } from './delivery'

describe('webhook delivery rules', () => {
  test('private, loopback, link-local and metadata addresses are private', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '224.0.0.1',
      // Review of stage 5, #5: what `new URL()` makes of [::ffff:127.0.0.1] and the metadata address, and missed ranges.
      '::ffff:7f00:1', '::ffff:a9fe:a9fe', 'fec0::1', '198.18.0.1', '64:ff9b::7f00:1', 'not-an-ip']) {
      expect({ ip, private: isPrivateAddress(ip) }).toEqual({ ip, private: true })
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111']) {
      expect({ ip, private: isPrivateAddress(ip) }).toEqual({ ip, private: false })
    }
  })

  test('signature header: t and v1 over timestamp.body', () => {
    expect(signatureHeader('whsec_x', 1758556803, '{}')).toMatch(/^t=1758556803,v1=[0-9a-f]{64}$/)
    expect(signatureHeader('whsec_x', 1758556803, '{}')).not.toBe(signatureHeader('whsec_x', 1758556803, '{ }'))
  })

  test('a timeout is reported without the URL', async () => {
    const fetcher = (async () => {
      throw Object.assign(new Error('timed out https://bot.example/hook?token=SECRET'), { name: 'TimeoutError' })
    }) as unknown as typeof fetch
    const r = await sendSigned('https://bot.example/hook?token=SECRET', 'whsec_x', 'evt_1', '{}', { allowPrivate: false, resolve: async () => ['8.8.8.8'], fetcher })
    expect(r).toMatchObject({ ok: false, statusCode: null, error: 'timeout after 10 s' })
    expect(JSON.stringify(r)).not.toContain('SECRET')
  })

  test('a URL with a mapped IPv6 loopback is refused before any request', async () => {
    for (const url of ['https://[::ffff:127.0.0.1]/hook', 'https://[::ffff:169.254.169.254]/latest/meta-data']) {
      const r = await sendSigned(url, 'whsec_x', 'evt_1', '{}', { allowPrivate: false, fetcher: (async () => { throw new Error('must not be called') }) as unknown as typeof fetch })
      expect(r.error).toBe('endpoint resolves to a private address')
    }
  })

  test('a literal private IP is refused without resolving', async () => {
    let called = false
    const r = await sendSigned('https://10.0.0.1/hook', 'whsec_x', 'evt_1', '{}', {
      allowPrivate: false,
      resolve: async () => {
        called = true
        return []
      },
    })
    expect(r.error).toBe('endpoint resolves to a private address')
    expect(called).toBe(false)
  })
})
