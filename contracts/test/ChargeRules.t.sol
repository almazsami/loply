// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";

/// @notice Spec §7 — control values for charge().
contract ChargeRulesTest is Base {
    // 1
    function test_ChargeExactlyAtCap() public {
        uint256 id = create(0);
        charge(id, CAP);
        assertEq(usdt.balanceOf(treasury), CAP);
        assertEq(usdt.balanceOf(payer), 1_000 * ONE - CAP);
    }

    // 2
    function test_ChargeOneUnitAboveCapReverts() public {
        uint256 id = create(0);
        expectChargeRevert(id, CAP + 1, LoplyMandates.AmountAboveCap.selector);
    }

    // 3
    function test_SecondChargeBeforePeriodReverts() public {
        uint256 id = create(0);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD - 1);
        expectChargeRevert(id, CAP, LoplyMandates.PeriodLimitExceeded.selector);
    }

    // 4
    function test_ChargeExactlyAtPeriodBoundary() public {
        uint256 id = create(0);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD);
        charge(id, CAP);
        assertEq(mandates.getMandate(id).cyclesDone, 2);
    }

    // 5
    function test_ChargeOnExhaustedMandateReverts() public {
        uint256 id = create(1);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD);
        expectChargeRevert(id, CAP, LoplyMandates.ChargesExhausted.selector);
    }

    // 6
    // Exhaustion is a condition, not a status: the last cycle stays open for top-ups.
    function test_LastAllowedCycleStaysActiveUntilNextWindow() public {
        uint256 id = create(2);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD);
        charge(id, CAP);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Active));
        vm.warp(block.timestamp + PERIOD);
        expectChargeRevert(id, CAP, LoplyMandates.ChargesExhausted.selector);
    }

    // 7
    function test_ChargeAtAndAfterExpiryReverts() public {
        uint256 id = create(0);
        uint40 expiry = mandates.getMandate(id).expiry;
        vm.warp(expiry - 1);
        charge(id, CAP); // last second before expiry still works
        vm.warp(expiry);
        expectChargeRevert(id, CAP, LoplyMandates.MandateExpired.selector);
        vm.warp(uint256(expiry) + 30 days);
        expectChargeRevert(id, CAP, LoplyMandates.MandateExpired.selector);
    }

    // 8
    function test_ZeroAmountReverts() public {
        uint256 id = create(0);
        expectChargeRevert(id, 0, LoplyMandates.ZeroAmount.selector);
    }

    // 9
    function test_BalanceBelowAmountReverts() public {
        address poor = makeAddr("poor");
        fund(poor, CAP - 1);
        uint256 id = createFor(poor, CAP, 0);
        expectChargeRevert(id, CAP, LoplyMandates.TransferFailed.selector);
        assertEq(mandates.getMandate(id).cyclesDone, 0);
    }

    // 10
    function test_RevokedApprovalRevertsAndMandateStaysActive() public {
        uint256 id = create(0);
        vm.prank(payer);
        usdt.approve(address(mandates), 0);
        expectChargeRevert(id, CAP, LoplyMandates.TransferFailed.selector);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Active));

        // re-approve: charges resume, nothing was consumed by the failure
        vm.prank(payer);
        usdt.approve(address(mandates), CAP);
        charge(id, CAP);
        assertEq(mandates.getMandate(id).cyclesDone, 1);
    }

    // 11
    function test_UnlimitedChargesUntilExpiry() public {
        uint256 id = create(0);
        uint40 expiry = mandates.getMandate(id).expiry;
        uint256 n;
        while (block.timestamp < expiry) {
            charge(id, ONE);
            n++;
            vm.warp(block.timestamp + PERIOD);
        }
        assertEq(n, 15); // 365 days / 25 days, rounded up
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Active));
        expectChargeRevert(id, ONE, LoplyMandates.MandateExpired.selector);
    }

    // 12
    function test_DelistedTokenStopsChargesAndRelistingResumes() public {
        uint256 id = create(0);
        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), false);
        expectChargeRevert(id, CAP, LoplyMandates.TokenNotAllowed.selector);
        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), true);
        charge(id, CAP);
    }

    // 13 — see CreateMandateTest.test_PeriodBelowOneDayReverts

    function test_FirstChargeAllowedRightAfterCreation() public {
        uint256 id = create(0);
        charge(id, CAP);
        assertEq(mandates.getMandate(id).windowStart, block.timestamp);
    }

    function test_UnknownMandateReverts() public {
        expectChargeRevert(999, CAP, LoplyMandates.MandateNotFound.selector);
    }

    function test_CancelledMandateReverts() public {
        uint256 id = create(0);
        vm.prank(payer);
        mandates.cancelByPayer(id);
        expectChargeRevert(id, CAP, LoplyMandates.MandateIsCancelled.selector);
    }

    function test_ChargeEmitsEventWithRefAndTreasury() public {
        uint256 id = create(0);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.Charged(id, payer, address(usdt), treasury, CAP, 1, CAP, REF);
        charge(id, CAP);
    }

    function test_LateRetryShiftsNextWindowFromActualCharge() public {
        uint256 id = create(0);
        charge(id, CAP);
        uint256 late = block.timestamp + PERIOD + 4 days; // retry landed 4 days late
        vm.warp(late);
        charge(id, CAP);
        vm.warp(late + PERIOD - 1);
        expectChargeRevert(id, CAP, LoplyMandates.PeriodLimitExceeded.selector);
    }

    function test_CounterCeilingStopsUnlimitedMandate() public {
        uint256 id = create(0);
        // Jump the counter to its ceiling via storage: mandate slot 2 holds chargesDone at bits 232..247.
        bytes32 slot2 = bytes32(uint256(_mandateSlot(id)) + 1);
        uint256 word = uint256(vm.load(address(mandates), slot2));
        word |= uint256(type(uint16).max) << 232;
        vm.store(address(mandates), slot2, bytes32(word));
        assertEq(mandates.getMandate(id).cyclesDone, type(uint16).max);
        expectChargeRevert(id, CAP, LoplyMandates.ChargesExhausted.selector);
    }

    function _mandateSlot(uint256 id) private pure returns (bytes32) {
        // Slot of `_mandates`, from `forge inspect LoplyMandates storageLayout`.
        return keccak256(abi.encode(id, uint256(MANDATES_SLOT)));
    }

    uint256 private constant MANDATES_SLOT = 13;
}
