// Adapted from di-sukharev/vibe.
import type { ChainAdapter } from './chains/adapter'
import { createEvmAdapter } from './chains/evm/evm-adapter'
import { loadNetworks, type EvmNetwork } from './chains/networks'
import { createPrisma, type DbClient } from './db'
import { loadEnv, type AppEnv } from './env'
import { createSecrets, loadSecretsKey, type Secrets } from './api/secrets'

export type BackendRuntime = {
  env: AppEnv
  prisma: DbClient
  chains: Map<string, { adapter: ChainAdapter; network: EvmNetwork }>
  /** Null without LOPLY_SECRETS_KEY (or ~/.loply/secrets.env): the merchant API stays off. */
  secrets: Secrets | null
  close: (timeoutMs?: number) => Promise<void>
}

export function createBackendRuntime(source: Record<string, string | undefined> = Bun.env): BackendRuntime {
  const env = loadEnv(source)
  const prisma = createPrisma(env.DATABASE_URL)
  const chains = new Map(
    loadNetworks(source).map((network) => [network.id, { adapter: createEvmAdapter(network), network }]),
  )
  const secretsKey = loadSecretsKey(source)
  const secrets = secretsKey ? createSecrets(secretsKey) : null
  let closed = false

  return {
    env,
    prisma,
    chains,
    secrets,
    close: async () => {
      if (closed) return
      closed = true
      await prisma.$disconnect()
    },
  }
}
