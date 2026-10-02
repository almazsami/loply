import type { DbClient } from '../db'
import { newId, type Secrets } from '../api/secrets'

export type NewMerchant = { merchantId: string; apiSecret: string; webhookSecret: string }

/** Webhooks go to https only; plain http is allowed for a receiver on this machine, in testnet only. */
export function checkWebhookUrl(raw: string, testnet: boolean): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new RangeError('webhook URL is not a URL')
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol === 'https:' && !local) return url.toString()
  if (url.protocol === 'http:' && local && testnet) return url.toString()
  throw new RangeError(testnet ? 'webhook URL must be https, or http on localhost' : 'webhook URL must be https to a public host')
}

/**
 * Creates a merchant with one API key and one webhook key. The secrets are returned once, to be
 * handed to the merchant; afterwards only their ids and fingerprints exist (src/api/secrets.ts).
 */
export async function createMerchant(
  prisma: DbClient,
  secrets: Secrets,
  input: { name: string; webhookUrl?: string | null },
): Promise<NewMerchant> {
  const name = input.name.trim()
  if (name.length === 0 || name.length > 200) throw new RangeError('merchant name must be 1..200 characters')
  const apiKeyId = newId('key')
  const webhookKeyId = newId('whk')
  const apiSecret = secrets.derive('api', apiKeyId)
  const webhookSecret = secrets.derive('webhook', webhookKeyId)
  const merchant = await prisma.merchant.create({
    data: {
      name,
      webhookUrl: input.webhookUrl ?? null,
      keys: {
        create: [
          { id: apiKeyId, purpose: 'api', fingerprint: secrets.fingerprint(apiSecret) },
          { id: webhookKeyId, purpose: 'webhook', fingerprint: secrets.fingerprint(webhookSecret) },
        ],
      },
    },
  })
  return { merchantId: merchant.id, apiSecret, webhookSecret }
}

/** The live webhook secret of a merchant, or null. The newest key signs. */
export async function webhookSecretOf(prisma: DbClient, secrets: Secrets, merchantId: string): Promise<string | null> {
  const key = await prisma.merchantKey.findFirst({
    where: { merchantId, purpose: 'webhook', revokedAt: null },
    orderBy: { createdAt: 'desc' },
  })
  if (!key) return null
  const secret = secrets.derive('webhook', key.id)
  if (secrets.fingerprint(secret) !== key.fingerprint) throw new Error('webhook key does not match the master key')
  return secret
}
