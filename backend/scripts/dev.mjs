#!/usr/bin/env bun
// One command for local development: database up, schema applied, API started with reload.
import { spawn } from 'node:child_process'

import { localDatabaseUrl } from '../src/local-db'
import { backendRoot, dockerHint, repositoryRoot, run } from './docker.mjs'

const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? localDatabaseUrl }

try {
  run('docker', ['compose', 'up', '-d', '--wait', 'postgres'], { cwd: repositoryRoot, hint: dockerHint })
  run('bun', ['run', 'prisma:generate'], { env })
  run('bun', ['run', 'prisma:deploy'], { env })
} catch (error) {
  console.error(error.message)
  process.exit(1)
}

const api = spawn('bun', ['--watch', 'src/index.ts'], { cwd: backendRoot, env, stdio: 'inherit' })
// `bun --watch` does not always exit on a signal, so it gets ten seconds and is then killed.
function stop(signal) {
  api.kill(signal)
  setTimeout(() => api.kill('SIGKILL'), 10_000).unref()
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal))
api.on('close', (code) => process.exit(code ?? 0))
