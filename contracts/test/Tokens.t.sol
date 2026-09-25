// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {
    NoReturnToken,
    FalseReturnToken,
    BlacklistToken,
    ReentrantToken,
    IReenterTarget,
    HookedPayer
} from "./mocks/Tokens.sol";

/// @notice Non-standard token behaviour and reentrancy — spec §6, §8 scenario 13.
contract TokensTest is Base {
    function _mandateFor(address token) internal returns (uint256 id) {
        vm.prank(admin);
        mandates.setTokenAllowed(token, true);
        vm.prank(payer);
        id = mandates.createMandate(token, CAP, CAP, PERIOD, 0, uint40(block.timestamp + 365 days), CHECKOUT);
    }

    function test_NoReturnTokenCharges() public {
        NoReturnToken t = new NoReturnToken();
        t.mint(payer, CAP);
        vm.prank(payer);
        t.approve(address(mandates), CAP);
        uint256 id = _mandateFor(address(t));
        charge(id, CAP);
        assertEq(t.balanceOf(treasury), CAP);
    }

    function test_NoReturnTokenFailureIsTransferFailed() public {
        NoReturnToken t = new NoReturnToken();
        uint256 id = _mandateFor(address(t)); // no balance, no allowance
        expectChargeRevert(id, CAP, LoplyMandates.TransferFailed.selector);
    }

    function test_FalseReturnTokenFailureIsTransferFailed() public {
        FalseReturnToken t = new FalseReturnToken();
        uint256 id = _mandateFor(address(t));
        expectChargeRevert(id, CAP, LoplyMandates.TransferFailed.selector);
        assertEq(mandates.getMandate(id).cyclesDone, 0);

        t.mint(payer, CAP);
        vm.prank(payer);
        t.approve(address(mandates), CAP);
        charge(id, CAP);
        assertEq(t.balanceOf(treasury), CAP);
    }

    function test_BlacklistedPayerIsTransferFailed() public {
        BlacklistToken t = new BlacklistToken();
        t.mint(payer, CAP);
        vm.prank(payer);
        t.approve(address(mandates), CAP);
        uint256 id = _mandateFor(address(t));
        t.setBlacklisted(payer, true);
        expectChargeRevert(id, CAP, LoplyMandates.TransferFailed.selector);
    }

    // Issuer freezes the treasury: every charge fails until the treasury is changed (48h timelock).
    function test_BlacklistedTreasuryBlocksChargesUntilTreasuryChanged() public {
        BlacklistToken t = new BlacklistToken();
        t.mint(payer, 10 * CAP);
        vm.prank(payer);
        t.approve(address(mandates), type(uint256).max);
        uint256 id = _mandateFor(address(t));
        t.setBlacklisted(treasury, true);
        expectChargeRevert(id, CAP, LoplyMandates.TransferFailed.selector);

        address newTreasury = makeAddr("newTreasury");
        vm.prank(admin);
        mandates.proposeTreasury(newTreasury);
        vm.warp(block.timestamp + 48 hours);
        vm.prank(admin);
        mandates.executeTreasury();
        charge(id, CAP);
        assertEq(t.balanceOf(newTreasury), CAP);
    }

    function test_ReentrantChargeFromTokenIsBlocked() public {
        ReentrantToken t = new ReentrantToken();
        t.mint(payer, 10 * CAP);
        vm.prank(payer);
        t.approve(address(mandates), type(uint256).max);
        uint256 id = _mandateFor(address(t));
        uint256 other = _mandateFor(address(t));

        // The token (acting as keeper would be needed anyway) tries to re-enter charge during transferFrom.
        vm.prank(admin);
        mandates.setKeeper(address(t));
        t.arm(IReenterTarget(address(mandates)), abi.encodeCall(IReenterTarget.charge, (other, CAP, REF)));

        vm.prank(address(t));
        mandates.charge(id, CAP, REF);
        assertFalse(t.reenterSucceeded());
        assertEq(mandates.getMandate(other).cyclesDone, 0);
        assertEq(t.balanceOf(treasury), CAP);
    }

    // A payer wallet cancels during its own charge, then the transfer fails. Without a guard the batch
    // rollback would silently revive a mandate whose MandateCancelled event was already emitted.
    function test_ReentrantCancelCannotBeSilentlyUndone() public {
        ReentrantToken t = new ReentrantToken();
        vm.prank(admin);
        mandates.setTokenAllowed(address(t), true);
        HookedPayer wallet = new HookedPayer(IReenterTarget(address(mandates)));
        bytes memory ret = wallet.call(
            address(mandates),
            abi.encodeCall(
                LoplyMandates.createMandate,
                (address(t), CAP, CAP, PERIOD, 0, uint40(block.timestamp + 365 days), CHECKOUT)
            )
        );
        uint256 id = abi.decode(ret, (uint256));
        wallet.setMandate(id);
        t.armPayerHook({failAfter: true});

        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = CAP;
        bytes32[] memory refs = new bytes32[](1);
        vm.prank(keeper);
        mandates.chargeBatch(ids, amounts, refs);

        if (wallet.cancelSucceeded()) {
            assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Cancelled), "cancel was undone");
        }
        assertFalse(wallet.cancelSucceeded(), "reentrant cancel should be blocked");
    }

    function test_EighteenDecimalsTokenCharges() public {
        // BNB Chain USDT has 18 decimals; contract is decimals-agnostic.
        uint256 cap = 50 * 1e18;
        usdt.mint(payer, cap);
        uint256 id = createFor(payer, cap, 0);
        charge(id, cap);
        assertEq(usdt.balanceOf(treasury), cap);
    }
}
