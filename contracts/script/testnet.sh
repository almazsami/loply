#!/usr/bin/env bash
# Testnet operations for stage 2a. Usage:
#   script/testnet.sh <bsc-testnet|polygon-amoy|anvil> deploy    # deploy LoplyMandates + test token
#   script/testnet.sh <bsc-testnet|polygon-amoy|anvil> mandate   # create a test mandate as the payer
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
  *) echo "usage: $0 <bsc-testnet|polygon-amoy|anvil> <deploy|mandate>" >&2; exit 2 ;;
esac

env_file="${LOPLY_TESTNET_ENV:-$HOME/.loply/testnet.env}"
[[ -r "$env_file" ]] || { echo "Key file $env_file not found" >&2; exit 1; }
set -a; source "$env_file"; set +a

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
    need_gwei=$(( 3500000 * price_gwei ))
    have_gwei=$(cast to-unit "$(cast balance "$DEPLOYER_ADDRESS" --rpc-url "$rpc")" gwei); have_gwei=${have_gwei%.*}
    (( have_gwei >= need_gwei )) || { echo "Need about $(cast from-wei "$need_gwei" gwei) native coin for the deploy, have $(cast from-wei "$have_gwei" gwei). Stopping." >&2; exit 1; }
    echo "Simulating..."
    forge script script/DeployTestnet.s.sol --rpc-url "$rpc" --quiet
    echo "Broadcasting..."
    LOPLY_WRITE_DEPLOYMENT=1 forge script script/DeployTestnet.s.sol --rpc-url "$rpc" --broadcast --slow --quiet ${gas_args[@]+"${gas_args[@]}"}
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
      cast send "$PAYER_ADDRESS" --value "$payer_gas" --private-key "$DEPLOYER_PRIVATE_KEY" --rpc-url "$rpc" ${gas_args[@]+"${gas_args[@]/--with-gas-price/--gas-price}"} >/dev/null
    fi
    echo "Simulating..."
    forge script script/CreateTestMandate.s.sol --rpc-url "$rpc" --quiet
    echo "Broadcasting..."
    forge script script/CreateTestMandate.s.sol --rpc-url "$rpc" --broadcast --slow --quiet ${gas_args[@]+"${gas_args[@]}"}
    id=$(cast call "$MANDATES_ADDRESS" 'mandateCount()(uint256)' --rpc-url "$rpc")
    echo "Mandate created. Backend reference:"; echo "  $network:$MANDATES_ADDRESS:$id"; link "$MANDATES_ADDRESS"
    ;;
  *) echo "usage: $0 <bsc-testnet|polygon-amoy|anvil> <deploy|mandate>" >&2; exit 2 ;;
esac
