import { afterAll, expect, test } from 'bun:test'

import { createApp } from './app'
import { createPrisma } from './db'

const prisma = createPrisma(Bun.env.DATABASE_URL!)
afterAll(() => prisma.$disconnect())

test('readiness is ok against the real test database', async () => {
  const res = await createApp({ prisma }).request('/health/ready')
  expect(res.status).toBe(200)
})
