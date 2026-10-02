import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Provider URLs with API keys live outside the repo in ~/.loply/rpc.env (RPC_URLS_<NETWORK>=a,b);
 * variables already set in the environment win. Nothing here prints a URL.
 */
export function providerEnv(): Record<string, string | undefined> {
  const file = join(homedir(), '.loply', 'rpc.env')
  const fromFile: Record<string, string> = {}
  if (existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const match = line.match(/^(RPC_URLS_[A-Z_]+)=(.*)$/)
      if (match) fromFile[match[1]!] = match[2]!.trim()
    }
  }
  return { ...fromFile, ...process.env }
}
