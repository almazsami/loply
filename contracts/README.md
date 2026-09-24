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
