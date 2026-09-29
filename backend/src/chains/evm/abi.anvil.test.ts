import { expect, test } from 'bun:test'

import { contractReasons } from '../adapter'
import { loplyMandatesEventsAbi, loplyMandatesReadAbi } from './abi'
import { artifact } from './anvil-harness'

test('hand-kept ABI matches the compiled contract', async () => {
  const { abi } = await artifact('LoplyMandates.sol', 'LoplyMandates')
  for (const entry of loplyMandatesReadAbi) {
    const compiled = abi.find((e) => e.type === 'function' && e.name === entry.name) as unknown as { inputs: unknown[]; outputs: unknown[] }
    const shape = (params: readonly unknown[]) => JSON.stringify(params, ['type', 'components'])
    expect(shape(compiled.inputs)).toBe(shape(entry.inputs))
    expect(shape(compiled.outputs)).toBe(shape(entry.outputs))
  }
})

test('hand-kept event ABI matches the compiled contract', async () => {
  const { abi } = await artifact('LoplyMandates.sol', 'LoplyMandates')
  for (const entry of loplyMandatesEventsAbi) {
    const compiled = abi.find((e) => e.type === 'event' && e.name === entry.name) as unknown as { inputs: unknown[] }
    expect(compiled).toBeDefined()
    // Order, types and which fields are indexed all change how a log decodes.
    const shape = (params: readonly unknown[]) => JSON.stringify(params, ['name', 'type', 'indexed'])
    expect(shape(compiled.inputs)).toBe(shape(entry.inputs))
  }
})

test('reason codes match the contract enum order', async () => {
  const source = await Bun.file(new URL('../../../../contracts/src/LoplyMandates.sol', import.meta.url)).text()
  const body = source.match(/enum Reason \{([^}]*)\}/)![1]!
  const names = body.split(',').map((s) => s.trim()).filter(Boolean)
  expect(names).toEqual([...contractReasons])
})
