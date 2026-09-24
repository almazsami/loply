// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @notice Period rule "total within a period window <= cap" and cap bounded by price — spec §3, §4, ADR 0003.
contract PeriodLimitTest is Base {
    uint256 internal constant PRICE = 4 * ONE; // CAP = 5 USDT sits between price and 2x price

    function _create(uint256 price, uint256 cap, uint16 maxCycles) internal returns (uint256 id) {
        vm.prank(payer);
        id = mandates.createMandate(
            address(usdt), price, cap, PERIOD, maxCycles, uint40(block.timestamp + 365 days), CHECKOUT
        );
    }

    // --- total per window --------------------------------------------------------

    function test_TopUpWithinWindowUpToCap() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, 1);
        charge(id, CAP - 1);
        assertEq(usdt.balanceOf(treasury), CAP);
        LoplyMandates.Mandate memory m = mandates.getMandate(id);
        assertEq(m.chargedInWindow, CAP);
        assertEq(m.cyclesDone, 1, "a top-up does not open a new cycle");
        expectChargeRevert(id, 1, LoplyMandates.PeriodLimitExceeded.selector);
    }

    function test_TopUpExactlyAtRemainingPassesOneMoreFails() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, PRICE);
        expectChargeRevert(id, CAP - PRICE + 1, LoplyMandates.PeriodLimitExceeded.selector);
        charge(id, CAP - PRICE);
    }

    /// Security review M-1: a stolen keeper charging 1 unit must not block the real charge of the period.
    function test_DustChargeDoesNotBlockRealCharge() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, 1); // attacker
        charge(id, PRICE); // legit charge for this period still fits
        assertEq(usdt.balanceOf(treasury), PRICE + 1);
    }

    function test_AmountAboveCapTakesPrecedenceOverWindow() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, 1);
        expectChargeRevert(id, CAP + 1, LoplyMandates.AmountAboveCap.selector);
    }

    function test_NewWindowResetsLimitAndCountsCycle() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, CAP);
        vm.warp(block.timestamp + PERIOD);
        charge(id, CAP);
        LoplyMandates.Mandate memory m = mandates.getMandate(id);
        assertEq(m.cyclesDone, 2);
        assertEq(m.chargedInWindow, CAP);
        assertEq(m.windowStart, block.timestamp);
    }

    function test_WindowIsAnchoredAtFirstChargeNotAtTopUp() public {
        uint256 id = _create(PRICE, CAP, 0);
        uint256 t0 = block.timestamp;
        charge(id, PRICE);
        vm.warp(t0 + 10 days);
        charge(id, CAP - PRICE); // top-up later in the same window
        vm.warp(t0 + PERIOD - 1);
        expectChargeRevert(id, 1, LoplyMandates.PeriodLimitExceeded.selector);
        vm.warp(t0 + PERIOD); // window opened at t0, not at the top-up
        charge(id, CAP);
    }

    function test_ChargedEventCarriesCycleAndWindowTotal() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, 1);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.Charged(id, payer, address(usdt), treasury, 2, 1, 3, REF);
        charge(id, 2);
    }

    function test_CapLoweredBelowChargedBlocksFurtherChargesWithoutUnderflow() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, PRICE);
        vm.prank(payer);
        mandates.updateCap(id, ONE); // below what was already charged this window
        expectChargeRevert(id, 1, LoplyMandates.PeriodLimitExceeded.selector);
        vm.warp(block.timestamp + PERIOD);
        charge(id, ONE);
    }

    function test_FailedTopUpKeepsWindowState() public {
        uint256 id = _create(PRICE, CAP, 0);
        charge(id, PRICE);
        LoplyMandates.Mandate memory before = mandates.getMandate(id);
        vm.prank(payer);
        usdt.approve(address(mandates), 0);
        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = 1;
        bytes32[] memory refs = new bytes32[](1);
        vm.prank(keeper);
        assertEq(mandates.chargeBatch(ids, amounts, refs), 0);
        assertEq(keccak256(abi.encode(mandates.getMandate(id))), keccak256(abi.encode(before)));
    }

    function test_DuplicateInBatchBothPassWhenTotalFitsCap() public {
        uint256 id = _create(PRICE, CAP, 0);
        uint256[] memory ids = new uint256[](2);
        ids[0] = ids[1] = id;
        uint256[] memory amounts = new uint256[](2);
        amounts[0] = 2 * ONE;
        amounts[1] = 3 * ONE;
        bytes32[] memory refs = new bytes32[](2);
        vm.prank(keeper);
        assertEq(mandates.chargeBatch(ids, amounts, refs), 2);
        assertEq(mandates.getMandate(id).chargedInWindow, CAP);
    }

    // --- cycles ------------------------------------------------------------------

    function test_LastCycleAllowsTopUpAndNextCycleIsExhausted() public {
        uint256 id = _create(PRICE, CAP, 2);
        charge(id, PRICE);
        vm.warp(block.timestamp + PERIOD);
        charge(id, PRICE);
        charge(id, CAP - PRICE); // top-up within the last allowed cycle
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Active));
        vm.warp(block.timestamp + PERIOD);
        expectChargeRevert(id, 1, LoplyMandates.ChargesExhausted.selector);
        (bool ok, LoplyMandates.Reason r) = mandates.previewCharge(id, 1);
        assertFalse(ok);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.ChargesExhausted));
    }

    function test_PayerCanCancelAfterLastCycle() public {
        uint256 id = _create(PRICE, CAP, 1);
        charge(id, PRICE);
        vm.prank(payer);
        mandates.cancelByPayer(id);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Cancelled));
    }

    // --- cap bounded by price ------------------------------------------------------

    function test_CreateStoresPrice() public {
        uint256 id = _create(PRICE, CAP, 0);
        assertEq(mandates.getMandate(id).price, PRICE);
    }

    function test_CreateRejectsZeroOrOversizedPrice() public {
        vm.startPrank(payer);
        vm.expectRevert(LoplyMandates.InvalidPrice.selector);
        mandates.createMandate(address(usdt), 0, CAP, PERIOD, 0, uint40(block.timestamp + 1 days), 0);
        vm.expectRevert(LoplyMandates.InvalidPrice.selector);
        mandates.createMandate(
            address(usdt), uint256(type(uint96).max) + 1, CAP, PERIOD, 0, uint40(block.timestamp + 1 days), 0
        );
        vm.stopPrank();
    }

    function test_CreateRejectsCapBelowPrice() public {
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        _create(PRICE, PRICE - 1, 0);
    }

    function test_CreateCapAtExactlyTwicePrice() public {
        _create(PRICE, 2 * PRICE, 0);
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        _create(PRICE, 2 * PRICE + 1, 0);
    }

    function test_UpdateCapBoundedByTwicePrice() public {
        uint256 id = _create(PRICE, CAP, 0);
        vm.startPrank(payer);
        mandates.updateCap(id, 2 * PRICE);
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        mandates.updateCap(id, 2 * PRICE + 1);
        mandates.updateCap(id, 1); // lowering, even below price, is the payer's right (ADR 0002, decision 2)
        vm.stopPrank();
        assertEq(mandates.getMandate(id).capPerPeriod, 1);
    }

    function test_CapBoundDoesNotOverflowAtMaxPrice() public {
        uint256 maxPrice = type(uint96).max;
        uint256 id = _create(maxPrice, maxPrice, 0);
        vm.prank(payer);
        mandates.updateCap(id, maxPrice); // 2x would exceed uint96; bound is clipped, not overflowed
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        vm.prank(payer);
        mandates.updateCap(id, maxPrice + 1);
    }

    // --- multiplier config -----------------------------------------------------------

    function test_DefaultMultiplierIsTwo() public view {
        assertEq(mandates.capMultiplierBps(), 20_000);
    }

    function test_MultiplierOnlyOwnerAndBounded() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        mandates.setCapMultiplier(30_000);

        vm.startPrank(admin);
        vm.expectRevert(LoplyMandates.InvalidMultiplier.selector);
        mandates.setCapMultiplier(9_999);
        vm.expectRevert(LoplyMandates.InvalidMultiplier.selector);
        mandates.setCapMultiplier(50_001);
        mandates.setCapMultiplier(10_000);
        mandates.setCapMultiplier(50_000);
        vm.stopPrank();
    }

    function test_MultiplierAppliesToNewCapsNotExisting() public {
        uint256 id = _create(PRICE, 2 * PRICE, 0);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.CapMultiplierSet(20_000, 15_000);
        vm.prank(admin);
        mandates.setCapMultiplier(15_000);

        assertEq(mandates.getMandate(id).capPerPeriod, 2 * PRICE, "existing cap untouched");
        charge(id, 2 * PRICE);

        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        _create(PRICE, 2 * PRICE, 0);
        _create(PRICE, PRICE * 15_000 / 10_000, 0);

        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        vm.prank(payer);
        mandates.updateCap(id, 2 * PRICE); // raising back above the new bound is refused
    }
}
