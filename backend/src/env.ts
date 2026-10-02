import { z } from 'zod'

const envSchema = z.object({
  NODE_ENV: z.string().optional(),
  // Loopback by default: nothing in the backend is meant to be reachable from the network yet.
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  // Where sign_url points (api-spec §3.2); the checkout page is stage 5a.
  LOPLY_CHECKOUT_URL: z.string().url().default('https://pay.loply.io/m/'),
  // The built checkout page (checkout/dist); served at /m/{token} when the directory exists.
  LOPLY_CHECKOUT_DIST: z.string().min(1).optional(),
  // Header with the payer's country, set by a trusted proxy (e.g. cf-ipcountry). Unset: no region cut-off.
  LOPLY_GEO_HEADER: z.string().min(1).optional(),
  // Stage 2a debugging routes (/internal/...). Off unless asked for, and loopback-only even then.
  LOPLY_INTERNAL_ROUTES: z.enum(['on', 'off']).default('off'),
  SHUTDOWN_GRACE_SECONDS: z.coerce.number().int().positive().max(60).default(20),
})

export type AppEnv = z.infer<typeof envSchema>

export function loadEnv(source: Record<string, string | undefined>): AppEnv {
  const parsed = envSchema.safeParse(source)
  if (!parsed.success) {
    // Names only, never values: a value may be a secret.
    const fields = parsed.error.issues.map((issue) => issue.path.join('.')).join(', ')
    throw new Error(`Invalid backend environment: ${fields}`)
  }
  return parsed.data
}
