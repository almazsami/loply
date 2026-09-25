import { expect, test } from 'bun:test'

import { loadEnv } from './env'

test('loadEnv applies defaults and binds to loopback', () => {
  const env = loadEnv({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/db' })
  expect(env.HOST).toBe('127.0.0.1')
  expect(env.PORT).toBe(3000)
})

test('loadEnv rejects a missing DATABASE_URL', () => {
  expect(() => loadEnv({})).toThrow('DATABASE_URL')
})

test('loadEnv error names the field but never echoes its value', () => {
  const secret = 'not-a-port-but-maybe-a-secret'
  let message = ''
  try {
    loadEnv({ DATABASE_URL: 'postgresql://x', PORT: secret })
  } catch (error) {
    message = (error as Error).message
  }
  expect(message).toContain('PORT')
  expect(message).not.toContain(secret)
})
