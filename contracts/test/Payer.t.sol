// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @notice createMandate, cancelByPayer, updateCap — spec §4, §7 #13, §8 scenarios 1–7.
contract PayerTest is Base {
    uint40 internal expiry;

    function setUp() public override {
        super.setUp();
        expiry = uint40(block.timestamp + 365 days);
    }

    // --- createMandate -------------------------------------------------------

    function test_CreateStoresMandateAndEmitsEvent() public {
        vm.expectEmit(address(mandates));
        emit LoplyMandates.MandateCreated(1, payer, address(usdt), CAP, CAP, PERIOD, 12, expiry, CHECKOUT);
        vm.prank(payer);
        uint256 id = mandates.createMandate(address(usdt), CAP, CAP, PERIOD, 12, expiry, CHECKOUT);

        assertEq(id, 1);
        assertEq(mandates.mandateCount(), 1);
        LoplyMandates.Mandate memory m = mandates.getMandate(id);
        assertEq(m.payer, payer);
        assertEq(m.token, address(usdt));
        assertEq(m.capPerPeriod, CAP);
        assertEq(m.period, PERIOD);
        assertEq(m.maxCycles, 12);
        assertEq(m.cyclesDone, 0);
        assertEq(m.expiry, expiry);
        assertEq(m.windowStart, 0);
        assertEq(uint8(m.status), uint8(LoplyMandates.MandateStatus.Active));
    }

    function test_IdsAreSequential() public {
        assertEq(create(0), 1);
        assertEq(create(0), 2);
        assertEq(createFor(stranger, CAP, 0), 3);
    }

    function test_CreateRejectsTokenNotWhitelisted() public {
        vm.expectRevert(LoplyMandates.TokenNotAllowed.selector);
        vm.prank(payer);
        mandates.createMandate(makeAddr("random"), CAP, CAP, PERIOD, 0, expiry, CHECKOUT);
    }

    function test_CreateRejectsZeroCap() public {
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        vm.prank(payer);
        mandates.createMandate(address(usdt), CAP, 0, PERIOD, 0, expiry, CHECKOUT);
    }

    function test_CreateRejectsCapAboveUint96() public {
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        vm.prank(payer);
        mandates.createMandate(
            address(usdt), type(uint96).max, uint256(type(uint96).max) + 1, PERIOD, 0, expiry, CHECKOUT
        );
    }

    function test_CreateAcceptsCapAtUint96Max() public {
        vm.prank(payer);
        uint256 id =
            mandates.createMandate(address(usdt), type(uint96).max, type(uint96).max, PERIOD, 0, expiry, CHECKOUT);
        assertEq(mandates.getMandate(id).capPerPeriod, type(uint96).max);
    }

    // §7 #13
    function test_PeriodBelowOneDayReverts() public {
        vm.expectRevert(LoplyMandates.PeriodTooShort.selector);
        vm.prank(payer);
        mandates.createMandate(address(usdt), CAP, CAP, 1 days - 1, 0, expiry, CHECKOUT);
    }

    function test_PeriodExactlyOneDayAccepted() public {
        vm.prank(payer);
        mandates.createMandate(address(usdt), CAP, CAP, 1 days, 0, expiry, CHECKOUT);
    }

    function test_CreateRejectsExpiryNowOrPast() public {
        vm.startPrank(payer);
        vm.expectRevert(LoplyMandates.InvalidExpiry.selector);
        mandates.createMandate(address(usdt), CAP, CAP, PERIOD, 0, uint40(block.timestamp), CHECKOUT);
        vm.expectRevert(LoplyMandates.InvalidExpiry.selector);
        mandates.createMandate(address(usdt), CAP, CAP, PERIOD, 0, uint40(block.timestamp - 1), CHECKOUT);
        vm.stopPrank();
    }

    function test_CreateBlockedWhilePaused() public {
        vm.prank(guardian);
        mandates.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(payer);
        mandates.createMandate(address(usdt), CAP, CAP, PERIOD, 0, expiry, CHECKOUT);
    }

    // --- Scenario 1–3 -------------------------------------------------------

    // Scenario 1 + 2 + 3: create, charge immediately, wait a period, charge, exhaust.
    function test_Scenario_FullLifecycle() public {
        uint256 id = create(3);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD);
        charge(id, 4 * ONE); // actual amount may be below the cap
        vm.warp(block.timestamp + PERIOD);
        charge(id, CAP);
        assertEq(usdt.balanceOf(treasury), 2 * CAP + 4 * ONE);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Active));
        vm.warp(block.timestamp + PERIOD);
        expectChargeRevert(id, CAP, LoplyMandates.ChargesExhausted.selector);
    }

    // --- cancelByPayer ------------------------------------------------------

    // Scenario 4
    function test_Scenario_CancelByPayerStopsChargesImmediately() public {
        uint256 id = create(0);
        charge(id, CAP);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.MandateCancelled(id);
        vm.prank(payer);
        mandates.cancelByPayer(id);
        vm.warp(block.timestamp + PERIOD);
        expectChargeRevert(id, CAP, LoplyMandates.MandateIsCancelled.selector);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Cancelled));
    }

    // Scenario 5
    function test_Scenario_CancelWorksWhilePaused() public {
        uint256 id = create(0);
        vm.prank(guardian);
        mandates.pause();
        vm.prank(payer);
        mandates.cancelByPayer(id);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Cancelled));
    }

    function test_CancelIsTerminal() public {
        uint256 id = create(0);
        vm.startPrank(payer);
        mandates.cancelByPayer(id);
        vm.expectRevert(LoplyMandates.MandateNotActive.selector);
        mandates.cancelByPayer(id);
        vm.expectRevert(LoplyMandates.MandateNotActive.selector);
        mandates.updateCap(id, CAP * 2);
        vm.stopPrank();
    }

    function test_CancelAfterAllCyclesUsedIsAllowed() public {
        uint256 id = create(1);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD);
        vm.prank(payer);
        mandates.cancelByPayer(id);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Cancelled));
    }

    function test_CancelUnknownReverts() public {
        vm.expectRevert(LoplyMandates.MandateNotFound.selector);
        vm.prank(payer);
        mandates.cancelByPayer(42);
    }

    // Scenario 7 (cancel part)
    function test_Scenario_OnlyPayerCanCancel() public {
        uint256 id = create(0);
        address[4] memory others = [stranger, keeper, admin, guardian];
        for (uint256 i; i < others.length; ++i) {
            vm.expectRevert(LoplyMandates.NotPayer.selector);
            vm.prank(others[i]);
            mandates.cancelByPayer(id);
        }
    }

    // --- updateCap ----------------------------------------------------------

    // Scenario 6
    function test_Scenario_RaiseCapThenChargeAtNewCap() public {
        uint256 id = create(0);
        expectChargeRevert(id, CAP * 2, LoplyMandates.AmountAboveCap.selector);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.CapUpdated(id, CAP, CAP * 2);
        vm.prank(payer);
        mandates.updateCap(id, CAP * 2);
        charge(id, CAP * 2);
        assertEq(usdt.balanceOf(treasury), CAP * 2);
    }

    function test_LowerCapBlocksChargeAboveIt() public {
        uint256 id = create(0);
        vm.prank(payer);
        mandates.updateCap(id, ONE);
        expectChargeRevert(id, CAP, LoplyMandates.AmountAboveCap.selector);
    }

    // Scenario 7 (cap part)
    function test_Scenario_OnlyPayerCanUpdateCap() public {
        uint256 id = create(0);
        address[4] memory others = [stranger, keeper, admin, guardian];
        for (uint256 i; i < others.length; ++i) {
            vm.expectRevert(LoplyMandates.NotPayer.selector);
            vm.prank(others[i]);
            mandates.updateCap(id, CAP * 100);
        }
        assertEq(mandates.getMandate(id).capPerPeriod, CAP);
    }

    function test_UpdateCapRejectsInvalid() public {
        uint256 id = create(0);
        vm.startPrank(payer);
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        mandates.updateCap(id, 0);
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        mandates.updateCap(id, uint256(type(uint96).max) + 1);
        vm.stopPrank();
    }

    function test_UpdateCapWorksWhilePaused() public {
        uint256 id = create(0);
        vm.prank(admin);
        mandates.pause();
        vm.prank(payer);
        mandates.updateCap(id, ONE);
        assertEq(mandates.getMandate(id).capPerPeriod, ONE);
    }

    function test_UpdateCapDoesNotTouchOtherFields() public {
        uint256 id = create(3);
        charge(id, CAP);
        LoplyMandates.Mandate memory before = mandates.getMandate(id);
        vm.prank(payer);
        mandates.updateCap(id, CAP + 1);
        LoplyMandates.Mandate memory afterUpdate = mandates.getMandate(id);
        assertEq(afterUpdate.payer, before.payer);
        assertEq(afterUpdate.token, before.token);
        assertEq(afterUpdate.windowStart, before.windowStart);
        assertEq(afterUpdate.period, before.period);
        assertEq(afterUpdate.cyclesDone, before.cyclesDone);
        assertEq(afterUpdate.expiry, before.expiry);
        assertEq(afterUpdate.maxCycles, before.maxCycles);
        assertEq(uint8(afterUpdate.status), uint8(before.status));
    }
}
