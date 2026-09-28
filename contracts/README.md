# Loply contracts

Mandate contract for recurring stablecoin charges on EVM networks (BNB Chain, Polygon).

- Spec: [`docs/specs/mandate-contract-spec.md`](../docs/specs/mandate-contract-spec.md)
- Decisions: [`docs/decisions/`](../docs/decisions/)

## Commands

Run from this `contracts/` directory.

```bash
forge build
forge test
forge test --gas-report
```

Dependencies are pinned git submodules (`lib/`). After a fresh clone:

```bash
git submodule update --init --recursive
```

## Testnet deployment

Keys live in `~/.loply/testnet.env` (outside the repo) and are never printed. Scripts refuse any
chain that is not BSC testnet (97), Polygon Amoy (80002) or local anvil (31337), both in the shell
wrapper and inside the Solidity scripts. Each broadcast is preceded by a free simulation.

```bash
script/testnet.sh bsc-testnet deploy    # LoplyMandates + worthless TestUSD, writes deployments/bsc-testnet.json
script/testnet.sh bsc-testnet mandate   # test customer signs a $4/25-day mandate, prints its reference
```

On testnets the admin is a plain key, not the mainnet Safe 2-of-3 (ADR 0002).
