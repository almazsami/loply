import { expect, test } from 'bun:test'

import { contractReasons } from '../adapter'
import { loplyMandatesReadAbi } from './abi'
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

test('reason codes match the contract enum order', async () => {
  const source = await Bun.file(new URL('../../../../contracts/src/LoplyMandates.sol', import.meta.url)).text()
  const body = source.match(/enum Reason \{([^}]*)\}/)![1]!
  const names = body.split(',').map((s) => s.trim()).filter(Boolean)
  expect(names).toEqual([...contractReasons])
})
