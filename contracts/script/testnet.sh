#!/usr/bin/env bash
# Testnet operations for stage 2a. Usage:
#   script/testnet.sh <bsc-testnet|polygon-amoy|anvil> deploy    # deploy LoplyMandates + test token
#   script/testnet.sh <bsc-testnet|polygon-amoy|anvil> mandate   # create a test mandate as the payer
#   script/testnet.sh <network> charge <mandate id> <amount units> # keeper charges a mandate (stage 3)
#   script/testnet.sh <network> stray <amount units>               # payer sends tokens straight to the treasury
#
# Keys are read from $LOPLY_TESTNET_ENV (default ~/.loply/testnet.env), never from the repo, and are
# never printed. Every broadcast is preceded by a free simulation against the live chain.
set -euo pipefail
cd "$(dirname "$0")/.."

network="${1:-}"; action="${2:-}"
case "$network" in
  bsc-testnet)  chain_id=97;    rpc="${RPC_URL:-https://bsc-testnet-rpc.publicnode.com}"; explorer="https://testnet.bscscan.com"; payer_gas="0.005ether"; gas_args=() ;;
  # Amoy nodes suggest ~55 gwei, but blocks include 25 gwei tips (sampled 2026-09-28) and the base fee
  # is near zero: pinning the tip at the network minimum makes a deploy ~2x cheaper in faucet POL.
  polygon-amoy) chain_id=80002; rpc="${RPC_URL:-https://polygon-amoy-bor-rpc.publicnode.com}"; explorer="https://amoy.polygonscan.com"; payer_gas="0.01ether"; gas_args=(--with-gas-price 26gwei --priority-gas-price 25gwei) ;;
  anvil)        chain_id=31337; rpc="${RPC_URL:-http://127.0.0.1:8545}"; explorer=""; payer_gas="0.05ether"; gas_args=() ;;
  *) echo "usage: $0 <bsc-testnet|polygon-amoy|anvil> <deploy|mandate|charge|stray|sweep>  (charge <mandate> <amount> [chargeRef]; stray|sweep <amount>)" >&2; exit 2 ;;
esac

env_file="${LOPLY_TESTNET_ENV:-$HOME/.loply/testnet.env}"
[[ -r "$env_file" ]] || { echo "Key file $env_file not found" >&2; exit 1; }
# Sourced, not exported: each command below gets only the one key it needs, through its environment
# (never on the command line, where `ps` shows it). Addresses are public and exported.
source "$env_file"
export DEPLOYER_ADDRESS KEEPER_ADDRESS GUARDIAN_ADDRESS TREASURY_ADDRESS PAYER_ADDRESS

# The deployer key may hold real funds on a mainnet: refuse any node that is not the expected testnet.
actual=$(cast chain-id --rpc-url "$rpc")
[[ "$actual" == "$chain_id" ]] || { echo "RPC reports chain $actual, expected $chain_id. Stopping." >&2; exit 1; }

link() { [[ -n "$explorer" ]] && echo "  $explorer/address/$1" || true; }
deployment="deployments/$network.json"

case "$action" in
  deploy)
    [[ -e "$deployment" ]] && { echo "$deployment exists; this network is already deployed." >&2; exit 1; }
    echo "Deployer $DEPLOYER_ADDRESS balance: $(cast balance "$DEPLOYER_ADDRESS" --ether --rpc-url "$rpc")"
    # Stop before spending anything if the deploy cannot finish: a half-done deploy wastes the gas.
    # In gwei: wei amounts above ~9.2 coins overflow bash integers.
    price_gwei=$(cast to-unit "$(cast gas-price --rpc-url "$rpc")" gwei); price_gwei=$(( ${price_gwei%.*} + 1 ))
    [[ ${#gas_args[@]} -gt 0 ]] && price_gwei=26
    need_gwei=$(( 4600000 * price_gwei ))  # v2 deploy measured 4.36M gas on BSC testnet, 2026-10-02
    have_gwei=$(cast to-unit "$(cast balance "$DEPLOYER_ADDRESS" --rpc-url "$rpc")" gwei); have_gwei=${have_gwei%.*}
    (( have_gwei >= need_gwei )) || { echo "Need about $(cast from-wei "$need_gwei" gwei) native coin for the deploy, have $(cast from-wei "$have_gwei" gwei). Stopping." >&2; exit 1; }
    echo "Simulating..."
    DEPLOYER_PRIVATE_KEY=$DEPLOYER_PRIVATE_KEY forge script script/DeployTestnet.s.sol --rpc-url "$rpc" --quiet
    echo "Broadcasting..."
    DEPLOYER_PRIVATE_KEY=$DEPLOYER_PRIVATE_KEY LOPLY_WRITE_DEPLOYMENT=1 forge script script/DeployTestnet.s.sol --rpc-url "$rpc" --broadcast --slow --quiet ${gas_args[@]+"${gas_args[@]}"}
    mandates=$(jq -r .mandates "$deployment"); token=$(jq -r .token "$deployment")
    # The file is written during simulation; trust it only once both contracts exist on-chain.
    for a in "$mandates" "$token"; do
      [[ "$(cast code "$a" --rpc-url "$rpc")" != "0x" ]] || { rm -f "$deployment"; echo "No code at $a; deployment not recorded." >&2; exit 1; }
    done
    [[ "$(cast call "$mandates" 'tokenAllowed(address)(bool)' "$token" --rpc-url "$rpc")" == "true" ]] \
      || { rm -f "$deployment"; echo "Token not allowed on the contract; deployment not recorded." >&2; exit 1; }
    echo "Deployed to $network:"; echo " LoplyMandates $mandates"; link "$mandates"; echo " TestUSD $token"; link "$token"
    ;;
  mandate)
    [[ -r "$deployment" ]] || { echo "$deployment not found; run deploy first." >&2; exit 1; }
    export MANDATES_ADDRESS=$(jq -r .mandates "$deployment") TOKEN_ADDRESS=$(jq -r .token "$deployment")
    # The payer needs gas for three transactions; top it up from the deployer with test coins.
    if [[ "$(cast balance "$PAYER_ADDRESS" --rpc-url "$rpc")" -lt "$(cast to-wei "${payer_gas%ether}")" ]]; then
      echo "Funding payer with $payer_gas of test coin for gas..."
      DEPLOYER_PRIVATE_KEY=$DEPLOYER_PRIVATE_KEY FUND_WEI=$(cast to-wei "${payer_gas%ether}") \
        forge script script/TestCharge.s.sol --sig "runFundPayer()" --rpc-url "$rpc" --broadcast --slow --quiet ${gas_args[@]+"${gas_args[@]}"} >/dev/null
    fi
    echo "Simulating..."
    PAYER_PRIVATE_KEY=$PAYER_PRIVATE_KEY forge script script/CreateTestMandate.s.sol --rpc-url "$rpc" --quiet
    echo "Broadcasting..."
    PAYER_PRIVATE_KEY=$PAYER_PRIVATE_KEY forge script script/CreateTestMandate.s.sol --rpc-url "$rpc" --broadcast --slow --quiet ${gas_args[@]+"${gas_args[@]}"}
    id=$(cast call "$MANDATES_ADDRESS" 'mandateCount()(uint256)' --rpc-url "$rpc")
    echo "Mandate created. Backend reference:"; echo "  $network:$MANDATES_ADDRESS:$id"; link "$MANDATES_ADDRESS"
    ;;
  charge|stray|sweep)
    [[ -r "$deployment" ]] || { echo "$deployment not found; run deploy first." >&2; exit 1; }
    export MANDATES_ADDRESS=$(jq -r .mandates "$deployment") TOKEN_ADDRESS=$(jq -r .token "$deployment") TREASURY_ADDRESS=$(jq -r .treasury "$deployment")
    if [[ "$action" == charge ]]; then
      export MANDATE_ID="${3:?mandate id}" AMOUNT="${4:?amount in minimal units}"; sig="run()"; who=$KEEPER_ADDRESS
      [[ -n "${5:-}" ]] && export CHARGE_REF="$5"
      key_env=(KEEPER_PRIVATE_KEY="$KEEPER_PRIVATE_KEY")
    elif [[ "$action" == sweep ]]; then
      [[ -n "${PAYOUT_ADDRESS:-}" ]] || { echo "PAYOUT_ADDRESS missing in $env_file" >&2; exit 1; }
      export AMOUNT="${3:?amount in minimal units}" PAYOUT_ADDRESS; sig="runSweep()"; who=$TREASURY_ADDRESS
      key_env=(TREASURY_PRIVATE_KEY="$TREASURY_PRIVATE_KEY")
    else
      export AMOUNT="${3:?amount in minimal units}"; sig="runStray()"; who=$PAYER_ADDRESS
      key_env=(PAYER_PRIVATE_KEY="$PAYER_PRIVATE_KEY")
    fi
    [[ "$AMOUNT" =~ ^[1-9][0-9]*$ ]] || { echo "Amount must be a positive integer in minimal units" >&2; exit 1; }
    echo "Sender balance: $(cast balance "$who" --ether --rpc-url "$rpc")"
    echo "Simulating..."
    env "${key_env[@]}" forge script script/TestCharge.s.sol --sig "$sig" --rpc-url "$rpc" --quiet
    echo "Broadcasting..."
    # x3 gas: the contract reverts with OutOfGas() unless 100k gas is left right before the token
    # transfer (TRANSFER_GAS_RESERVE, spec §5). x2 was not enough for a first charge on Amoy
    # (2026-10-01: limit 144k, 82k left at the transfer). The keeper sizes it as estimate + reserve.
    env "${key_env[@]}" forge script script/TestCharge.s.sol --sig "$sig" --rpc-url "$rpc" --broadcast --slow --quiet --gas-estimate-multiplier 300 ${gas_args[@]+"${gas_args[@]}"}
    tx=$(jq -r '.transactions[-1].hash' "broadcast/TestCharge.s.sol/$chain_id/${sig%()}-latest.json" 2>/dev/null || true)
    echo "Sent: $tx"; [[ -n "$explorer" && -n "$tx" ]] && echo "  $explorer/tx/$tx" || true
    ;;
  *) echo "usage: $0 <bsc-testnet|polygon-amoy|anvil> <deploy|mandate|charge|stray|sweep>  (charge <mandate> <amount> [chargeRef]; stray|sweep <amount>)" >&2; exit 2 ;;
esac
