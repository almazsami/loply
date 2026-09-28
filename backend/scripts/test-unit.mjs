#!/usr/bin/env bun
// Adapted from di-sukharev/vibe. Tests that need no database and no network.
import { backendTestFiles, selectBackendTestRun } from './test-files.mjs'
import { backendRoot, run } from './docker.mjs'

const { unit } = backendTestFiles(backendRoot)
if (unit.length === 0) {
  console.error('No backend unit tests found. That is almost certainly a glob or layout problem.')
  process.exit(1)
}

try {
  const { testFiles, bunTestArgs } = selectBackendTestRun(unit, process.argv.slice(2))
  run('bun', ['run', 'prisma:generate'])
  run('bun', ['test', ...testFiles, ...bunTestArgs])
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
