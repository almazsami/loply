import { expect, test } from 'bun:test'

import { createApp, isLoopbackHost } from './app'

const upDb = { $queryRaw: (async () => [{ '?column?': 1 }]) as never }
const downDb = {
  $queryRaw: (async () => {
    throw new Error('connection refused')
  }) as never,
}

test('GET /health answers ok without touching the database', async () => {
  const res = await createApp({ prisma: downDb }).request('/health')
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ status: 'ok' })
})

test('GET /health/ready reports 503 when the database is down', async () => {
  const res = await createApp({ prisma: downDb }).request('/health/ready')
  expect(res.status).toBe(503)
})

test('GET /health/ready reports ok when the database answers', async () => {
  const res = await createApp({ prisma: upDb }).request('/health/ready')
  expect(res.status).toBe(200)
})

test('unknown route is a JSON 404', async () => {
  const res = await createApp({ prisma: upDb }).request('/nope')
  expect(res.status).toBe(404)
  expect((await res.json()).error.code).toBe('NOT_FOUND')
})

test.each([
  ['127.0.0.1', true],
  ['localhost', true],
  ['::1', true],
  ['0.0.0.0', false],
  ['192.168.1.10', false],
  ['', false],
])('isLoopbackHost(%p) is %p', (host, expected) => {
  expect(isLoopbackHost(host)).toBe(expected)
})
