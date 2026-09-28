// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Script, console} from "forge-std/Script.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {TestUSD} from "./testnet/TestUSD.sol";
import {TestnetGuard} from "./testnet/TestnetGuard.sol";

/// @notice Acts as a test customer: mints test tokens, approves the contract, signs a mandate for
///         a $4 monthly plan with a cap of two prices (ADR 0003) and a 25-day period (ADR 0002).
contract CreateTestMandate is Script {
    uint256 internal constant PRICE = 4e6; // 4 tUSD, 6 decimals
    uint256 internal constant CAP = 8e6;
    uint32 internal constant PERIOD = 25 days;
    uint256 internal constant MINT = 100e6;

    function run() external returns (uint256 mandateId) {
        mandateId = create(
            vm.envUint("PAYER_PRIVATE_KEY"),
            LoplyMandates(vm.envAddress("MANDATES_ADDRESS")),
            TestUSD(vm.envAddress("TOKEN_ADDRESS"))
        );
        console.log("mandate id", mandateId);
    }

    function create(uint256 payerKey, LoplyMandates mandates, TestUSD token) public returns (uint256 mandateId) {
        TestnetGuard.check();
        vm.startBroadcast(payerKey);
        token.mint(vm.addr(payerKey), MINT);
        token.approve(address(mandates), type(uint256).max);
        mandateId = mandates.createMandate(
            address(token), PRICE, CAP, PERIOD, 0, uint40(block.timestamp + 365 days), keccak256("loply-stage-2a-demo")
        );
        vm.stopBroadcast();
    }
}
