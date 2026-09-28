import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const backendRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
export const repositoryRoot = resolve(backendRoot, '..')

/** Runs a command and stops the script on failure, with a message a non-developer can act on. */
export function run(command, args, { cwd = backendRoot, env = process.env, hint } = {}) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' })
  if (result.error?.code === 'ENOENT') {
    throw new Error(`"${command}" is not installed or not on PATH.${hint ? ` ${hint}` : ''}`)
  }
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (exit ${result.status}).${hint ? ` ${hint}` : ''}`)
  }
}

export const dockerHint = 'Is Docker Desktop running? Look for the whale icon in the menu bar.'
