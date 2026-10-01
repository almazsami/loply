#!/usr/bin/env bun
// Adapted from di-sukharev/vibe. Starts a throwaway PostgreSQL in Docker, applies migrations,
// runs *.integration.test.* files against it and removes it again, pass or fail. Contracts are
// compiled first: the confirmation service tests also start a throwaway anvil.
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

import { localTestDatabaseUrl } from '../src/local-db'
import { backendTestFiles, selectBackendTestRun } from './test-files.mjs'
import { backendRoot, dockerHint, repositoryRoot, run } from './docker.mjs'

const { integration } = backendTestFiles(backendRoot)
const project = `loply-it-${randomUUID().slice(0, 8)}`
const compose = ['compose', '-p', project]
const env = { ...process.env, DATABASE_URL: localTestDatabaseUrl }

let failed = false
try {
  if (integration.length === 0) throw new Error('No *.integration.test.* files found')
  const { testFiles, bunTestArgs } = selectBackendTestRun(integration, process.argv.slice(2))
  run('docker', [...compose, 'up', '-d', '--wait', 'postgres_test'], { cwd: repositoryRoot, hint: dockerHint })
  run('forge', ['build', '--quiet'], { cwd: resolve(repositoryRoot, 'contracts') })
  run('bun', ['run', 'prisma:generate'], { env })
  run('bun', ['run', 'prisma:deploy'], { env })
  run('bun', ['test', ...testFiles, ...bunTestArgs, '--timeout=30000'], { env })
} catch (error) {
  console.error(error.message)
  failed = true
} finally {
  try {
    run('docker', [...compose, 'down', '--volumes', '--remove-orphans'], { cwd: repositoryRoot })
  } catch (error) {
    console.error(`Cleanup failed: ${error.message}`)
    failed = true
  }
}
process.exit(failed ? 1 : 0)
