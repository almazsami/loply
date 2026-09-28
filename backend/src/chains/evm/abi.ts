/**
 * The subset of `LoplyMandates` the backend reads. Kept by hand for type inference;
 * `abi.anvil.test.ts` fails if it drifts from the compiled contract.
 */
export const loplyMandatesReadAbi = [
  {
    type: 'function',
    name: 'getMandate',
    stateMutability: 'view',
    inputs: [{ name: 'mandateId', type: 'uint256' }],
    outputs: [
      {
        name: '',
        type: 'tuple',
        internalType: 'struct LoplyMandates.Mandate',
        components: [
          { name: 'payer', type: 'address', internalType: 'address' },
          { name: 'capPerPeriod', type: 'uint96', internalType: 'uint96' },
          { name: 'token', type: 'address', internalType: 'address' },
          { name: 'windowStart', type: 'uint40', internalType: 'uint40' },
          { name: 'period', type: 'uint32', internalType: 'uint32' },
          { name: 'cyclesDone', type: 'uint16', internalType: 'uint16' },
          { name: 'status', type: 'uint8', internalType: 'enum LoplyMandates.MandateStatus' },
          { name: 'chargedInWindow', type: 'uint96', internalType: 'uint96' },
          { name: 'price', type: 'uint96', internalType: 'uint96' },
          { name: 'expiry', type: 'uint40', internalType: 'uint40' },
          { name: 'maxCycles', type: 'uint16', internalType: 'uint16' },
        ],
      },
    ],
  },
  {
    type: 'function',
    name: 'previewCharge',
    stateMutability: 'view',
    inputs: [
      { name: 'mandateId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [
      { name: 'ok', type: 'bool' },
      { name: 'reason', type: 'uint8' },
    ],
  },
] as const

/** `LoplyMandates.MandateStatus`. */
export const mandateStatus = { None: 0, Active: 1, Cancelled: 2 } as const
