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

/** Events the confirmation service reads. `abi.anvil.test.ts` checks them against the build. */
export const loplyMandatesEventsAbi = [
  {
    type: 'event',
    name: 'MandateCreated',
    inputs: [
      { name: 'mandateId', type: 'uint256', indexed: true },
      { name: 'payer', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: true },
      { name: 'price', type: 'uint256', indexed: false },
      { name: 'capPerPeriod', type: 'uint256', indexed: false },
      { name: 'period', type: 'uint32', indexed: false },
      { name: 'maxCycles', type: 'uint16', indexed: false },
      { name: 'expiry', type: 'uint40', indexed: false },
      { name: 'checkoutRef', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Charged',
    inputs: [
      { name: 'mandateId', type: 'uint256', indexed: true },
      { name: 'payer', type: 'address', indexed: true },
      { name: 'token', type: 'address', indexed: false },
      { name: 'treasury', type: 'address', indexed: false },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'cycle', type: 'uint16', indexed: false },
      { name: 'chargedInWindow', type: 'uint256', indexed: false },
      { name: 'chargeRef', type: 'bytes32', indexed: true },
    ],
  },
  {
    type: 'event',
    name: 'ChargeFailed',
    inputs: [
      { name: 'mandateId', type: 'uint256', indexed: true },
      { name: 'chargeRef', type: 'bytes32', indexed: true },
      { name: 'reason', type: 'uint8', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'MandateCancelled',
    inputs: [{ name: 'mandateId', type: 'uint256', indexed: true }],
  },
  {
    type: 'event',
    name: 'CapUpdated',
    inputs: [
      { name: 'mandateId', type: 'uint256', indexed: true },
      { name: 'oldCap', type: 'uint256', indexed: false },
      { name: 'newCap', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'TreasuryProposed',
    inputs: [
      { name: 'newTreasury', type: 'address', indexed: true },
      { name: 'eta', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'TreasuryChanged',
    inputs: [
      { name: 'previousTreasury', type: 'address', indexed: true },
      { name: 'newTreasury', type: 'address', indexed: true },
    ],
  },
] as const

/** ERC-20 `Transfer`, to catch money reaching the treasury outside a mandate. */
export const erc20TransferEventAbi = {
  type: 'event',
  name: 'Transfer',
  inputs: [
    { name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'value', type: 'uint256', indexed: false },
  ],
} as const

/** ERC-20 reads for the payer's funds (api-spec §3.2 `onchain`). */
export const erc20ReadAbi = [
  { type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ type: 'uint256' }],
  },
] as const

/** The keeper's only call (ADR 0002): one mandate per batch for now; failures emit ChargeFailed. */
export const loplyMandatesKeeperAbi = [
  {
    type: 'function',
    name: 'chargeBatch',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'ids', type: 'uint256[]' },
      { name: 'amounts', type: 'uint256[]' },
      { name: 'chargeRefs', type: 'bytes32[]' },
    ],
    outputs: [{ name: 'succeeded', type: 'uint256' }],
  },
] as const

/** Checkout (stage 5a): creating a mandate, by the payer or by signature (ADR 0005), and its nonces. */
export const loplyMandatesCheckoutAbi = [
  {
    type: 'function',
    name: 'createMandate',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'price', type: 'uint256' },
      { name: 'capPerPeriod', type: 'uint256' },
      { name: 'period', type: 'uint32' },
      { name: 'maxCycles', type: 'uint16' },
      { name: 'expiry', type: 'uint40' },
      { name: 'checkoutRef', type: 'bytes32' },
    ],
    outputs: [{ name: 'mandateId', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'createMandateWithSig',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'payer', type: 'address' },
      {
        name: 'terms',
        type: 'tuple',
        components: [
          { name: 'token', type: 'address' },
          { name: 'price', type: 'uint256' },
          { name: 'capPerPeriod', type: 'uint256' },
          { name: 'period', type: 'uint32' },
          { name: 'maxCycles', type: 'uint16' },
          { name: 'expiry', type: 'uint40' },
          { name: 'checkoutRef', type: 'bytes32' },
        ],
      },
      { name: 'nonce', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'signature', type: 'bytes' },
      {
        name: 'permit',
        type: 'tuple',
        components: [
          { name: 'value', type: 'uint256' },
          { name: 'deadline', type: 'uint256' },
          { name: 'v', type: 'uint8' },
          { name: 'r', type: 'bytes32' },
          { name: 's', type: 'bytes32' },
        ],
      },
    ],
    outputs: [{ name: 'mandateId', type: 'uint256' }],
  },
  { type: 'function', name: 'nonces', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] },
] as const

/** EIP-712 type the payer signs for createMandateWithSig; must equal MANDATE_AUTHORIZATION_TYPEHASH. */
export const mandateAuthorizationTypes = {
  MandateAuthorization: [
    { name: 'payer', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'price', type: 'uint256' },
    { name: 'capPerPeriod', type: 'uint256' },
    { name: 'period', type: 'uint32' },
    { name: 'maxCycles', type: 'uint16' },
    { name: 'expiry', type: 'uint40' },
    { name: 'checkoutRef', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const

/** ERC-20 calls of checkout: approve, and EIP-2612 nonces of permit tokens. */
export const erc20CheckoutAbi = [
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'value', type: 'uint256' },
    ],
    outputs: [{ type: 'bool' }],
  },
  { type: 'function', name: 'nonces', stateMutability: 'view', inputs: [{ name: 'owner', type: 'address' }], outputs: [{ type: 'uint256' }] },
] as const
