import type { EvmNetwork } from '../chains/networks'
import type { DbClient } from '../db'
import { Prisma } from '../generated/prisma/client'
import { boundTerms } from './mandates'
import { formatUnits } from './pricing'

type Db = Prisma.TransactionClient | DbClient
type ChargeRow = Prisma.ChargeGetPayload<{ include: { attempts: true } }>
type MandateRow = Prisma.MandateGetPayload<{ include: { plan: true } }>

/**
 * A charge as the API and webhooks show it (api-spec §3.3, webhooks-spec §2). The split is what
 * was actually charged when an attempt reached the chain (a lowered cap reduces our fees, never
 * the merchant's share), otherwise the plan's.
 */
export async function chargeView(db: Db, c: ChargeRow, m: MandateRow, networks: EvmNetwork[]) {
  const sent = [...c.attempts].reverse().find((a) => a.chargeIntentId !== null && ['mined', 'sent', 'signed'].includes(a.status))
  const intent = sent?.chargeIntentId ? await db.chargeIntent.findUnique({ where: { id: sent.chargeIntentId } }) : null
  const { network, token } = boundTerms(m)
  const price = await db.planPrice.findFirstOrThrow({ where: { planId: m.planId, network, token } })
  const d = price.decimals
  const pick = (fromIntent: Prisma.Decimal | undefined, planned: Prisma.Decimal) => formatUnits(BigInt((fromIntent ?? planned).toFixed(0)), d)
  return {
    charge_id: c.id,
    mandate_id: c.mandateId,
    plan_id: m.planId,
    customer_ref: m.customerRef,
    status: c.status,
    amount_charged: pick(intent?.amount, c.amount),
    merchant_amount: pick(intent?.merchantCredit, c.merchantCredit),
    commission: pick(intent?.commission, c.commission),
    transaction_fee: pick(intent?.transactionFee, c.transactionFee),
    network: networks.find((n) => n.id === c.network)?.chain ?? c.network,
    token: m.token,
    tx_hash: c.txHash,
    payer_address: m.payerAddress,
    due_at: c.dueAt.toISOString(),
    charged_at: c.completedAt?.toISOString() ?? null,
    failures: c.failures,
    failure_reason: c.lastReason,
    next_attempt_at: c.status === 'failed' ? (c.nextAttemptAt?.toISOString() ?? null) : null,
    charges_done: m.chargesDone,
    max_charges: m.plan.maxCharges,
    metadata: m.metadata,
  }
}
