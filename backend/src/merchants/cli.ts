// Merchant onboarding by us (owner's decision 2026-10-02). Run from backend/:
//   bun run merchant init                          create the master key file ~/.loply/secrets.env once
//   bun run merchant create "<name>" [webhook_url] new merchant; its secrets go to a 0600 file, never to the screen
//   bun run merchant set-webhook <id> <url|none>   where the merchant's webhooks go
//   bun run merchant list                          merchants and their key ids
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createSecrets, ensureSecretsFile, loadSecretsKey } from '../api/secrets'
import { loadNetworks } from '../chains/networks'
import { providerEnv } from '../chains/provider-env'
import { createPrisma } from '../db'
import { localDatabaseUrl } from '../local-db'
import { checkWebhookUrl, createMerchant } from './merchants'

const [command, ...args] = process.argv.slice(2)

async function main() {
  if (command === 'init') {
    console.log(ensureSecretsFile() === 'created' ? 'created ~/.loply/secrets.env' : '~/.loply/secrets.env already exists; left as is')
    return
  }
  const key = loadSecretsKey(process.env)
  if (!key) throw new Error('no master key: run `bun run merchant init` first')
  const secrets = createSecrets(key)
  const prisma = createPrisma(process.env.DATABASE_URL ?? localDatabaseUrl)
  try {
    if (command === 'create') {
      const [name, webhook] = args
      if (!name) throw new Error('usage: bun run merchant create "<name>" [webhook_url]')
      const testnet = ((ns) => ns.length > 0 && ns.every((n) => n.testnet))(loadNetworks(providerEnv()))
      const created = await createMerchant(prisma, secrets, { name, webhookUrl: webhook ? checkWebhookUrl(webhook, testnet) : null })
      const dir = join(homedir(), '.loply', 'merchants')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const file = join(dir, `${created.merchantId}.env`)
      writeFileSync(
        file,
        `LOPLY_MERCHANT_ID=${created.merchantId}\nLOPLY_API_SECRET=${created.apiSecret}\nLOPLY_WEBHOOK_SECRET=${created.webhookSecret}\n`,
        { mode: 0o600, flag: 'wx' },
      )
      chmodSync(file, 0o600)
      console.log(`merchant ${created.merchantId} created; secrets in ${file} (hand them over, then delete the file)`)
      return
    }
    if (command === 'set-webhook') {
      const [id, url] = args
      if (!id || !url) throw new Error('usage: bun run merchant set-webhook <merchantId> <url|none>')
      const testnet = ((ns) => ns.length > 0 && ns.every((n) => n.testnet))(loadNetworks(providerEnv()))
      await prisma.merchant.update({ where: { id }, data: { webhookUrl: url === 'none' ? null : checkWebhookUrl(url, testnet) } })
      console.log('webhook URL updated')
      return
    }
    if (command === 'list') {
      const rows = await prisma.merchant.findMany({ include: { keys: true }, orderBy: { createdAt: 'asc' } })
      for (const m of rows) {
        const keys = m.keys.map((k) => `${k.purpose}:${k.id}${k.revokedAt ? ' (revoked)' : ''}`).join(', ')
        console.log(`${m.id}  ${m.name}  webhook=${m.webhookUrl ?? '-'}  ${keys}`)
      }
      return
    }
    throw new Error('usage: bun run merchant <init|create|set-webhook|list> ...')
  } finally {
    await prisma.$disconnect()
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'failed')
  process.exit(1)
})
