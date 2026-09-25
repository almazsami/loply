#!/usr/bin/env bash
# Measures full-transaction gas (receipt gasUsed, incl. 21000 base + calldata) of LoplyMandates
# against the real USDT contract on a local anvil fork. Nothing is sent to a live network.
#
# Usage: script/gas/measure.sh <network-name> <rpc-url> <token> <decimals> <balance-slot>
#   script/gas/measure.sh bsc     https://bsc-dataseed.bnbchain.org 0x55d398326f99059fF775485246999027B3197955 18 1
#   script/gas/measure.sh polygon https://polygon.drpc.org          0xc2132D05D31c914a87C6611C10748AEb04B58e8F  6 0
set -euo pipefail

NAME=$1 FORK_RPC=$2 TOKEN=$3 DECIMALS=$4 SLOT=$5
PORT=${PORT:-8611}
RPC=http://127.0.0.1:$PORT
NPAYERS=64
PERIOD=$((25 * 86400))
CAP=$(cast parse-units 5 "$DECIMALS")

cd "$(dirname "$0")/../.."

FORK_BLOCK=$(cast block-number --rpc-url "$FORK_RPC")
anvil --fork-url "$FORK_RPC" --fork-block-number "$FORK_BLOCK" --port "$PORT" --silent >/dev/null 2>&1 &
ANVIL_PID=$!
trap 'kill $ANVIL_PID 2>/dev/null' EXIT
for _ in $(seq 1 60); do cast chain-id --rpc-url $RPC >/dev/null 2>&1 && break; sleep 1; done

# Fresh, never-used addresses. Anvil's well-known dev accounts are NOT used: on real chains they
# carry EIP-7702 delegations to third-party code, which distorts or breaks the measurement.
fresh() { # label -> impersonated, gas-funded address with no code and no history
  local a
  a=$(cast to-check-sum-address "0x$(cast keccak "loply-gas-$1" | cut -c27-66)")
  cast rpc anvil_impersonateAccount "$a" --rpc-url $RPC >/dev/null
  cast rpc anvil_setBalance "$a" 0x3635C9ADC5DEA00000 --rpc-url $RPC >/dev/null
  [ "$(cast code "$a" --rpc-url $RPC)" = "0x" ] || { echo "address $a has code" >&2; exit 1; }
  echo "$a"
}
ADMIN=$(fresh admin) KEEPER=$(fresh keeper) GUARDIAN=$(fresh guardian) TREASURY=$(fresh treasury)
PAYERS=()
for i in $(seq 1 $NPAYERS); do PAYERS+=("$(fresh "payer-$i")"); done

LAST_RECEIPT=""
send() { # from, to, sig, args... -> prints gasUsed (decimal); fails on revert
  local from=$1; shift
  LAST_RECEIPT=$(cast send --unlocked --from "$from" --rpc-url $RPC --json "$@")
  [ "$(echo "$LAST_RECEIPT" | jq -r '.status')" = "0x1" ] || { echo "tx reverted: $*" >&2; exit 1; }
  echo "$LAST_RECEIPT" | jq -r '.gasUsed' | xargs printf '%d\n'
}

MANDATES=$(forge create src/LoplyMandates.sol:LoplyMandates --unlocked --from "$ADMIN" --rpc-url $RPC \
  --broadcast --json --constructor-args "$ADMIN" "$KEEPER" "$GUARDIAN" "$TREASURY" | jq -r '.deployedTo')
send "$ADMIN" "$MANDATES" "setTokenAllowed(address,bool)" "$TOKEN" true >/dev/null

# Fund payers by writing the token balance slot directly (fork only).
BAL=$(cast to-uint256 "$(cast parse-units 100 "$DECIMALS")")
for p in "${PAYERS[@]}"; do
  cast rpc anvil_setStorageAt "$TOKEN" "$(cast index address "$p" "$SLOT")" "$BAL" --rpc-url $RPC >/dev/null
done

EXPIRY=$(($(cast block --rpc-url $RPC -f timestamp) + 365 * 86400))
APPROVE_GAS=""
CREATE_GAS=""
for i in "${!PAYERS[@]}"; do
  p=${PAYERS[$i]}
  g1=$(send "$p" "$TOKEN" "approve(address,uint256)" "$MANDATES" "$(cast max-uint)")
  g2=$(send "$p" "$MANDATES" "createMandate(address,uint256,uint256,uint32,uint16,uint40,bytes32)" \
    "$TOKEN" "$CAP" "$CAP" $PERIOD 0 $EXPIRY "$(cast keccak "checkout-$i")")
  [ -z "$APPROVE_GAS" ] && APPROVE_GAS=$g1 && CREATE_GAS=$g2
done
# mandate ids are 1..NPAYERS

ids_json() { # from, count -> "[a,b,...]"
  seq "$1" $(($1 + $2 - 1)) | paste -sd, - | sed 's/^/[/; s/$/]/'
}
amounts_json() { yes "$CAP" | head -n "$1" | paste -sd, - | sed 's/^/[/; s/$/]/'; }
refs_json() { for i in $(seq 1 "$1"); do cast keccak "ref-$2-$i"; done | paste -sd, - | sed 's/^/[/; s/$/]/'; }

CHARGED_TOPIC=$(cast keccak "Charged(uint256,address,address,address,uint256,uint16,uint256,bytes32)")
# Runs a keeper tx and verifies that exactly `expected` Charged events were emitted; prints gasUsed.
keeper_tx() { # expected, sig, args...
  local expected=$1; shift
  local receipt n
  receipt=$(cast send --unlocked --from "$KEEPER" --rpc-url $RPC --json "$MANDATES" "$@")
  [ "$(echo "$receipt" | jq -r '.status')" = "0x1" ] || { echo "keeper tx reverted" >&2; exit 1; }
  n=$(echo "$receipt" | jq --arg t "$CHARGED_TOPIC" '[.logs[] | select(.topics[0] == $t)] | length')
  [ "$n" = "$expected" ] || { echo "expected $expected Charged events, got $n (a charge failed)" >&2; exit 1; }
  echo "$receipt" | jq -r '.gasUsed' | xargs printf '%d\n'
}
charge() { keeper_tx 1 "charge(uint256,uint256,bytes32)" "$1" "$CAP" "$(cast keccak "c-$1-$2")"; }
batch() { # start, count, tag
  keeper_tx "$2" "chargeBatch(uint256[],uint256[],bytes32[])" \
    "$(ids_json "$1" "$2")" "$(amounts_json "$2")" "$(refs_json "$2" "$3")"
}

# Round 1: first charge of each mandate.
FIRST_COLD_TREASURY=$(charge 1 r1)   # treasury token balance 0 -> non-zero (once per treasury)
FIRST=$(charge 2 r1)
FIRST_B1=$(batch 3 1 r1)
FIRST_B10=$(batch 4 10 r1)
FIRST_B50=$(batch 14 50 r1)

# Round 2: a period later, repeat charges (the monthly steady state).
cast rpc evm_increaseTime $PERIOD --rpc-url $RPC >/dev/null
cast rpc evm_mine --rpc-url $RPC >/dev/null
REPEAT=$(charge 1 r2)
REPEAT_B1=$(batch 2 1 r2)
REPEAT_B10=$(batch 4 10 r2)
REPEAT_B50=$(batch 14 50 r2)

jq -n \
  --arg network "$NAME" --arg token "$TOKEN" --arg fork_rpc "$FORK_RPC" \
  --argjson fork_block "$FORK_BLOCK" --argjson decimals "$DECIMALS" \
  --argjson approve "$APPROVE_GAS" --argjson create "$CREATE_GAS" \
  --argjson first_cold_treasury "$FIRST_COLD_TREASURY" --argjson first "$FIRST" \
  --argjson first_b1 "$FIRST_B1" --argjson first_b10 "$FIRST_B10" --argjson first_b50 "$FIRST_B50" \
  --argjson repeat "$REPEAT" --argjson repeat_b1 "$REPEAT_B1" \
  --argjson repeat_b10 "$REPEAT_B10" --argjson repeat_b50 "$REPEAT_B50" \
  '{network:$network, token:$token, fork_rpc:$fork_rpc, fork_block:$fork_block, decimals:$decimals,
    payer:{approve:$approve, createMandate:$create},
    first_charge:{single_cold_treasury:$first_cold_treasury, single:$first,
                  batch_1:$first_b1, batch_10:$first_b10, batch_50:$first_b50,
                  per_charge_batch_10:($first_b10/10|floor), per_charge_batch_50:($first_b50/50|floor)},
    repeat_charge:{single:$repeat, batch_1:$repeat_b1, batch_10:$repeat_b10, batch_50:$repeat_b50,
                   per_charge_batch_10:($repeat_b10/10|floor), per_charge_batch_50:($repeat_b50/50|floor)}}'
