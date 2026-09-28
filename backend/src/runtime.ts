// Adapted from di-sukharev/vibe.
import type { ChainAdapter } from './chains/adapter'
import { createEvmAdapter } from './chains/evm/evm-adapter'
import { loadNetworks, type EvmNetwork } from './chains/networks'
import { createPrisma, type DbClient } from './db'
import { loadEnv, type AppEnv } from './env'

export type BackendRuntime = {
  env: AppEnv
  prisma: DbClient
  chains: Map<string, { adapter: ChainAdapter; network: EvmNetwork }>
  close: (timeoutMs?: number) => Promise<void>
}

export function createBackendRuntime(source: Record<string, string | undefined> = Bun.env): BackendRuntime {
  const env = loadEnv(source)
  const prisma = createPrisma(env.DATABASE_URL)
  const chains = new Map(
    loadNetworks(source).map((network) => [network.id, { adapter: createEvmAdapter(network), network }]),
  )
  let closed = false

  return {
    env,
    prisma,
    chains,
    close: async () => {
      if (closed) return
      closed = true
      await prisma.$disconnect()
    },
  }
}
