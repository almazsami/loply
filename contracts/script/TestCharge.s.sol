// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Script, console} from "forge-std/Script.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {TestUSD} from "./testnet/TestUSD.sol";
import {TestnetGuard} from "./testnet/TestnetGuard.sol";

/// @notice Testnet events: a keeper charge, a stray transfer to the treasury that the confirmation
///         service must mark `unattributed` (stage 3), and a treasury → payout sweep (stage 4).
///         Testnets only.
contract TestCharge is Script {
    error ChargeWouldFail(LoplyMandates.Reason reason);
    error TreasuryShort(uint256 balance, uint256 amount);

    function run() external {
        LoplyMandates mandates = LoplyMandates(vm.envAddress("MANDATES_ADDRESS"));
        uint256 id = vm.envUint("MANDATE_ID");
        uint256 amount = vm.envUint("AMOUNT");
        // CHARGE_REF lets the ledger test write the charge intent before the charge is sent.
        bytes32 chargeRef = vm.envOr("CHARGE_REF", keccak256(abi.encode("loply-stage-3", block.timestamp)));
        charge(vm.envUint("KEEPER_PRIVATE_KEY"), mandates, id, amount, chargeRef);
        console.log("charged mandate", id, "amount", amount);
    }

    function runStray() external {
        stray(
            vm.envUint("PAYER_PRIVATE_KEY"),
            TestUSD(vm.envAddress("TOKEN_ADDRESS")),
            vm.envAddress("TREASURY_ADDRESS"),
            vm.envUint("AMOUNT")
        );
    }

    /// Sweep from the treasury to the payout address. The ledger books it only if it matches the plan
    /// from `bun run ledger plan-sweep`; any other amount or address halts the network.
    function runSweep() external {
        sweep(
            vm.envUint("TREASURY_PRIVATE_KEY"),
            TestUSD(vm.envAddress("TOKEN_ADDRESS")),
            vm.envAddress("PAYOUT_ADDRESS"),
            vm.envUint("AMOUNT")
        );
    }

    function sweep(uint256 treasuryKey, TestUSD token, address payout, uint256 amount) public {
        TestnetGuard.check();
        uint256 have = token.balanceOf(vm.addr(treasuryKey));
        if (have < amount) revert TreasuryShort(have, amount);
        vm.broadcast(treasuryKey);
        token.transfer(payout, amount);
    }

    /// Test coins for the payer's gas, from the deployer. Replaces a `cast send --private-key`, which
    /// put the key on the command line.
    function runFundPayer() external {
        fund(vm.envUint("DEPLOYER_PRIVATE_KEY"), vm.envAddress("PAYER_ADDRESS"), vm.envUint("FUND_WEI"));
    }

    function fund(uint256 funderKey, address to, uint256 amount) public {
        TestnetGuard.check();
        vm.broadcast(funderKey);
        payable(to).transfer(amount);
    }

    /// Free check first (CLAUDE.md §4): a charge that would fail is never sent.
    function charge(uint256 keeperKey, LoplyMandates mandates, uint256 id, uint256 amount, bytes32 chargeRef) public {
        TestnetGuard.check();
        (bool ok, LoplyMandates.Reason reason) = mandates.previewCharge(id, amount);
        if (!ok) revert ChargeWouldFail(reason);
        vm.broadcast(keeperKey);
        mandates.charge(id, amount, chargeRef);
    }

    function stray(uint256 payerKey, TestUSD token, address treasury, uint256 amount) public {
        TestnetGuard.check();
        vm.broadcast(payerKey);
        token.transfer(treasury, amount);
    }
}
