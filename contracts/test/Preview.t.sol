// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";

/// @notice previewCharge — spec §4 "Чтение", §5. Guarantee: preview ok ⇔ charge succeeds.
contract PreviewTest is Base {
    function _preview(uint256 id, uint256 amount) internal view returns (bool ok, LoplyMandates.Reason r) {
        return mandates.previewCharge(id, amount);
    }

    function test_PreviewReasons() public {
        uint256 id = create(1);
        (bool ok, LoplyMandates.Reason r) = _preview(id, CAP);
        assertTrue(ok);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.None));

        (, r) = _preview(999, CAP);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.MandateNotFound));
        (, r) = _preview(id, 0);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.ZeroAmount));
        (, r) = _preview(id, CAP + 1);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.AmountAboveCap));

        vm.prank(payer);
        usdt.approve(address(mandates), CAP - 1);
        (, r) = _preview(id, CAP);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.InsufficientAllowance));

        address poor = makeAddr("poor");
        fund(poor, CAP - 1);
        uint256 poorId = createFor(poor, CAP, 0);
        (, r) = _preview(poorId, CAP);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.InsufficientBalance));

        vm.prank(guardian);
        mandates.pause();
        (ok, r) = _preview(poorId, CAP);
        assertFalse(ok);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.Paused));
    }

    function test_PreviewAfterStateChanges() public {
        uint256 id = create(1);
        charge(id, CAP);
        (, LoplyMandates.Reason r) = _preview(id, 1);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.PeriodLimitExceeded));
        vm.warp(block.timestamp + PERIOD);
        (, r) = _preview(id, 1);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.ChargesExhausted));
        vm.warp(block.timestamp - PERIOD);

        uint256 id2 = create(0);
        charge(id2, CAP);
        (, r) = _preview(id2, 1);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.PeriodLimitExceeded));

        vm.prank(payer);
        mandates.cancelByPayer(id2);
        (, r) = _preview(id2, CAP);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.MandateCancelled));

        uint256 id3 = create(0);
        vm.warp(mandates.getMandate(id3).expiry);
        (, r) = _preview(id3, CAP);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.MandateExpired));

        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), false);
        (, r) = _preview(id3, CAP);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.TokenNotAllowed));
    }

    struct Case {
        uint96 cap;
        uint256 amount;
        uint256 balance;
        uint256 allowance;
        uint16 maxCharges;
        uint8 priorCharges;
        uint32 elapsed;
        bool cancel;
        bool delist;
    }

    /// Randomised state: preview must predict charge exactly, and its reason must match the revert.
    function testFuzz_PreviewPredictsCharge(Case memory c) public {
        c.cap = uint96(bound(c.cap, 1, type(uint96).max));
        c.amount = bound(c.amount, 0, uint256(c.cap) * 2);
        c.balance = bound(c.balance, 0, uint256(c.cap) * 3);
        c.allowance = bound(c.allowance, 0, uint256(c.cap) * 3);
        c.priorCharges = uint8(bound(c.priorCharges, 0, 3));

        (, uint256 id) = _arrange(c);

        (bool ok, LoplyMandates.Reason reason) = mandates.previewCharge(id, c.amount);
        vm.prank(keeper);
        (bool success, bytes memory err) =
            address(mandates).call(abi.encodeCall(LoplyMandates.charge, (id, c.amount, REF)));

        assertEq(success, ok, "preview disagrees with charge");
        if (!success) assertEq(bytes4(err), _selectorFor(reason), "preview reason != revert reason");
    }

    function _arrange(Case memory c) internal returns (address p, uint256 id) {
        p = makeAddr("fuzzPayer");
        usdt.mint(p, uint256(c.cap) * 3 + c.balance);
        vm.prank(p);
        usdt.approve(address(mandates), type(uint256).max);
        id = createFor(p, c.cap, c.maxCharges);

        for (uint256 i; i < c.priorCharges; ++i) {
            (bool can,) = mandates.previewCharge(id, c.cap);
            if (can) charge(id, c.cap);
            vm.warp(block.timestamp + PERIOD);
        }
        // leave exactly `balance` on the payer
        uint256 have = usdt.balanceOf(p);
        vm.startPrank(p);
        usdt.transfer(stranger, have - (c.balance < have ? c.balance : have));
        usdt.approve(address(mandates), c.allowance);
        vm.stopPrank();

        vm.warp(block.timestamp + c.elapsed);
        if (c.cancel) {
            vm.prank(p);
            try mandates.cancelByPayer(id) {} catch {}
        }
        if (c.delist) {
            vm.prank(admin);
            mandates.setTokenAllowed(address(usdt), false);
        }
    }

    function _selectorFor(LoplyMandates.Reason r) internal pure returns (bytes4) {
        if (r == LoplyMandates.Reason.MandateNotFound) return LoplyMandates.MandateNotFound.selector;
        if (r == LoplyMandates.Reason.MandateCancelled) return LoplyMandates.MandateIsCancelled.selector;
        if (r == LoplyMandates.Reason.ChargesExhausted) return LoplyMandates.ChargesExhausted.selector;
        if (r == LoplyMandates.Reason.TokenNotAllowed) return LoplyMandates.TokenNotAllowed.selector;
        if (r == LoplyMandates.Reason.MandateExpired) return LoplyMandates.MandateExpired.selector;
        if (r == LoplyMandates.Reason.PeriodLimitExceeded) return LoplyMandates.PeriodLimitExceeded.selector;
        if (r == LoplyMandates.Reason.ZeroAmount) return LoplyMandates.ZeroAmount.selector;
        if (r == LoplyMandates.Reason.AmountAboveCap) return LoplyMandates.AmountAboveCap.selector;
        // Balance and allowance problems surface on-chain as TransferFailed.
        return LoplyMandates.TransferFailed.selector;
    }
}
