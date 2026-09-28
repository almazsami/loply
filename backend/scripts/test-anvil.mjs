#!/usr/bin/env bun
// Compiles the contracts, then runs *.anvil.test.* files; each starts its own throwaway anvil.
import { resolve } from 'node:path'

import { backendTestFiles, selectBackendTestRun } from './test-files.mjs'
import { backendRoot, repositoryRoot, run } from './docker.mjs'

const foundryHint = 'Is Foundry installed? `forge --version` should print a version.'

try {
  const { anvil } = backendTestFiles(backendRoot)
  if (anvil.length === 0) throw new Error('No *.anvil.test.* files found')
  const { testFiles, bunTestArgs } = selectBackendTestRun(anvil, process.argv.slice(2))
  run('forge', ['build', '--quiet'], { cwd: resolve(repositoryRoot, 'contracts'), hint: foundryHint })
  run('bun', ['test', ...testFiles, ...bunTestArgs, '--timeout=30000'])
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
