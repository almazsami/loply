// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Script} from "forge-std/Script.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {TestUSD} from "./testnet/TestUSD.sol";
import {TestnetGuard} from "./testnet/TestnetGuard.sol";

/// @notice Deploys LoplyMandates and a worthless test token on a testnet.
///         Admin is the deployer key (a plain key, not the mainnet Safe 2-of-3 from ADR 0002).
///         Keys come from the environment only; run it through `script/testnet.sh`.
contract DeployTestnet is Script {
    function run() external returns (LoplyMandates mandates, TestUSD token) {
        (mandates, token) = deploy(
            vm.envUint("DEPLOYER_PRIVATE_KEY"),
            vm.envAddress("KEEPER_ADDRESS"),
            vm.envAddress("GUARDIAN_ADDRESS"),
            vm.envAddress("TREASURY_ADDRESS")
        );
        if (vm.envOr("LOPLY_WRITE_DEPLOYMENT", false)) _record(mandates, token);
    }

    function deploy(uint256 deployerKey, address keeper, address guardian, address treasury)
        public
        returns (LoplyMandates mandates, TestUSD token)
    {
        TestnetGuard.check();
        address admin = vm.addr(deployerKey);
        vm.startBroadcast(deployerKey);
        mandates = new LoplyMandates(admin, keeper, guardian, treasury);
        token = new TestUSD();
        mandates.setTokenAllowed(address(token), true);
        vm.stopBroadcast();
    }

    function _record(LoplyMandates mandates, TestUSD token) private {
        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "scanFromBlock", block.number);
        vm.serializeAddress(k, "admin", mandates.owner());
        vm.serializeAddress(k, "keeper", mandates.keeper());
        vm.serializeAddress(k, "guardian", mandates.guardian());
        vm.serializeAddress(k, "treasury", mandates.treasury());
        vm.serializeAddress(k, "token", address(token));
        string memory json = vm.serializeAddress(k, "mandates", address(mandates));
        vm.writeJson(json, string.concat("deployments/", TestnetGuard.networkName(), ".json"));
    }
}
