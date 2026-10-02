import { describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'

import { checkWebhookUrl } from '../merchants/merchants'
import { signedPayload } from './auth'
import { createSecrets, hmacHex, newId, sameHex, SecretsConfigError } from './secrets'

const key = randomBytes(32).toString('base64')

describe('secrets', () => {
  test('a secret is stable per key id and differs by purpose, key id and master key', () => {
    const s = createSecrets(key)
    expect(s.derive('api', 'key_abcdefgh')).toBe(s.derive('api', 'key_abcdefgh'))
    expect(s.derive('api', 'key_abcdefgh')).not.toBe(s.derive('webhook', 'key_abcdefgh'))
    expect(s.derive('api', 'key_abcdefgh')).not.toBe(s.derive('api', 'key_abcdefgi'))
    expect(createSecrets(randomBytes(32).toString('base64')).derive('api', 'key_abcdefgh')).not.toBe(s.derive('api', 'key_abcdefgh'))
    expect(s.derive('api', 'key_abcdefgh').startsWith('sk_')).toBe(true)
    expect(s.derive('webhook', 'key_abcdefgh').startsWith('whsec_')).toBe(true)
  })

  test('a master key that is not 32 bytes is refused', () => {
    expect(() => createSecrets(randomBytes(16).toString('base64'))).toThrow(SecretsConfigError)
    expect(() => createSecrets('')).toThrow(SecretsConfigError)
  })

  test('ids are prefixed and unique', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId('pl')))
    expect(ids.size).toBe(1000)
    for (const id of ids) expect(id).toMatch(/^pl_[0-9a-f]{32}$/)
  })

  test('signature comparison', () => {
    const sig = hmacHex('secret', 'payload')
    expect(sameHex(sig, sig)).toBe(true)
    expect(sameHex(sig, hmacHex('secret', 'payload2'))).toBe(false)
    expect(sameHex(sig, sig.slice(0, 62))).toBe(false)
    expect(sameHex('zz'.repeat(32), sig)).toBe(false)
  })

  test('method and path are part of what is signed', () => {
    expect(signedPayload('1', 'get', '/v1/ping', '')).toBe('1.GET./v1/ping..')
    expect(signedPayload('1', 'POST', '/v1/payouts', '{}', 'k1')).toBe('1.POST./v1/payouts.k1.{}')
    expect(signedPayload('1', 'POST', '/v1/payouts', '{}', 'k1')).not.toBe(signedPayload('1', 'POST', '/v1/payouts', '{}', 'k2'))
    expect(signedPayload('1', 'GET', '/v1/mandates/md_1', '')).not.toBe(signedPayload('1', 'DELETE', '/v1/mandates/md_1', ''))
  })
})

describe('webhook URL', () => {
  test('https to a public host is accepted everywhere', () => {
    expect(checkWebhookUrl('https://bot.example.com/hook', false)).toBe('https://bot.example.com/hook')
  })
  test('http only to localhost and only in testnet', () => {
    expect(checkWebhookUrl('http://127.0.0.1:4000/hook', true)).toBe('http://127.0.0.1:4000/hook')
    expect(() => checkWebhookUrl('http://127.0.0.1:4000/hook', false)).toThrow(RangeError)
    expect(() => checkWebhookUrl('http://bot.example.com/hook', true)).toThrow(RangeError)
    expect(() => checkWebhookUrl('https://localhost/hook', false)).toThrow(RangeError)
    expect(() => checkWebhookUrl('ftp://x', true)).toThrow(RangeError)
    expect(() => checkWebhookUrl('not a url', true)).toThrow(RangeError)
  })
})
