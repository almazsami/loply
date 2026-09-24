// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {GasBurnerToken, MockToken, NestedToken, ReservingProxy} from "./mocks/Tokens.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

/// @notice chargeBatch — spec §4, §8 scenarios 9 and 14.
contract BatchTest is Base {
    function _arrays(uint256 n)
        internal
        pure
        returns (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs)
    {
        ids = new uint256[](n);
        amounts = new uint256[](n);
        refs = new bytes32[](n);
        for (uint256 i; i < n; ++i) {
            refs[i] = bytes32(i + 1);
        }
    }

    // Scenario 9: 5 mandates, 2 invalid → 3 charged, 2 ChargeFailed with correct reasons.
    function test_Scenario_BatchWithTwoInvalid() public {
        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(5);
        for (uint256 i; i < 5; ++i) {
            ids[i] = create(0);
            amounts[i] = CAP;
        }
        amounts[1] = CAP + 1; // above cap
        vm.prank(payer);
        mandates.cancelByPayer(ids[3]); // cancelled

        vm.expectEmit(address(mandates));
        emit LoplyMandates.Charged(ids[0], payer, address(usdt), treasury, CAP, 1, CAP, refs[0]);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.ChargeFailed(ids[1], refs[1], LoplyMandates.Reason.AmountAboveCap);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.Charged(ids[2], payer, address(usdt), treasury, CAP, 1, CAP, refs[2]);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.ChargeFailed(ids[3], refs[3], LoplyMandates.Reason.MandateCancelled);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.Charged(ids[4], payer, address(usdt), treasury, CAP, 1, CAP, refs[4]);

        vm.prank(keeper);
        uint256 ok = mandates.chargeBatch(ids, amounts, refs);

        assertEq(ok, 3);
        assertEq(usdt.balanceOf(treasury), 3 * CAP);
        assertEq(mandates.getMandate(ids[1]).cyclesDone, 0);
    }

    function test_TransferFailureInBatchRollsBackOnlyThatMandate() public {
        address poor = makeAddr("poor");
        fund(poor, 1);
        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(2);
        ids[0] = createFor(poor, CAP, 1);
        ids[1] = create(1);
        amounts[0] = CAP;
        amounts[1] = CAP;

        vm.expectEmit(address(mandates));
        emit LoplyMandates.ChargeFailed(ids[0], refs[0], LoplyMandates.Reason.TransferFailed);
        vm.prank(keeper);
        assertEq(mandates.chargeBatch(ids, amounts, refs), 1);

        // The failed mandate is untouched: not counted, not exhausted, can be retried at once.
        LoplyMandates.Mandate memory m = mandates.getMandate(ids[0]);
        assertEq(m.cyclesDone, 0);
        assertEq(m.windowStart, 0);
        assertEq(uint8(m.status), uint8(LoplyMandates.MandateStatus.Active));
        assertEq(mandates.getMandate(ids[1]).cyclesDone, 1);
        assertEq(uint8(status(ids[1])), uint8(LoplyMandates.MandateStatus.Active));

        fund(poor, CAP);
        charge(ids[0], CAP);
    }

    function test_DuplicateIdInBatchChargesOnce() public {
        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(2);
        ids[0] = ids[1] = create(0);
        amounts[0] = amounts[1] = CAP;
        vm.expectEmit(address(mandates));
        emit LoplyMandates.ChargeFailed(ids[1], refs[1], LoplyMandates.Reason.PeriodLimitExceeded);
        vm.prank(keeper);
        assertEq(mandates.chargeBatch(ids, amounts, refs), 1);
        assertEq(usdt.balanceOf(treasury), CAP);
    }

    function test_BatchRejectsMalformedInput() public {
        vm.startPrank(keeper);
        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(0);
        vm.expectRevert(LoplyMandates.EmptyBatch.selector);
        mandates.chargeBatch(ids, amounts, refs);

        (ids, amounts, refs) = _arrays(51);
        vm.expectRevert(LoplyMandates.BatchTooLarge.selector);
        mandates.chargeBatch(ids, amounts, refs);

        (ids,,) = _arrays(2);
        (, amounts, refs) = _arrays(3);
        vm.expectRevert(LoplyMandates.LengthMismatch.selector);
        mandates.chargeBatch(ids, amounts, refs);

        (ids, amounts,) = _arrays(2);
        (,, refs) = _arrays(1);
        vm.expectRevert(LoplyMandates.LengthMismatch.selector);
        mandates.chargeBatch(ids, amounts, refs);
        vm.stopPrank();
    }

    function test_BatchOfFiftySucceeds() public {
        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(50);
        for (uint256 i; i < 50; ++i) {
            address p = makeAddr(string(abi.encode(i)));
            fund(p, CAP);
            ids[i] = createFor(p, CAP, 0);
            amounts[i] = CAP;
        }
        vm.prank(keeper);
        assertEq(mandates.chargeBatch(ids, amounts, refs), 50);
        assertEq(usdt.balanceOf(treasury), 50 * CAP);
    }

    // Scenario 14: running out of gas must revert the whole batch, not mark payers as failed.
    function test_Scenario_OutOfGasRevertsWholeBatch() public {
        GasBurnerToken burner = new GasBurnerToken();
        vm.prank(admin);
        mandates.setTokenAllowed(address(burner), true);

        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(2);
        ids[0] = create(0);
        vm.prank(payer);
        ids[1] = mandates.createMandate(address(burner), CAP, CAP, PERIOD, 0, uint40(block.timestamp + 30 days), 0);
        amounts[0] = amounts[1] = CAP;

        vm.expectRevert(LoplyMandates.OutOfGas.selector);
        vm.prank(keeper);
        mandates.chargeBatch{gas: 1_000_000}(ids, amounts, refs);

        // nothing happened, including the valid first charge
        assertEq(usdt.balanceOf(treasury), 0);
        assertEq(mandates.getMandate(ids[0]).cyclesDone, 0);
    }

    function test_LowGasOnRealTokenDoesNotProduceFalseFailure() public {
        _assertNoFalseFailureUnderLowGas(usdt, 60_000, 700_000, 1_000);
        _assertNoFalseFailureAtGasEdge(usdt);
    }

    /// Polygon USDT0 sits behind a proxy: an out-of-gas in the inner (implementation) frame
    /// leaves more than 1/64 of the gas behind, so a pure "gas left after the call" check misses it.
    function test_LowGasOnProxiedTokenDoesNotProduceFalseFailure() public {
        MockToken proxied = MockToken(
            address(new ERC1967Proxy(address(new MockToken(6)), abi.encodeCall(MockToken.mint, (address(this), 0))))
        );
        vm.prank(admin);
        mandates.setTokenAllowed(address(proxied), true);
        proxied.mint(payer, 1_000 * ONE);
        vm.prank(payer);
        proxied.approve(address(mandates), type(uint256).max);
        _assertNoFalseFailureUnderLowGas(proxied, 60_000, 700_000, 1_000);
        _assertNoFalseFailureAtGasEdge(proxied);
    }

    /// Token logic one call frame deeper (ledger contract): reproduces the Polygon USDT0 finding offline.
    function test_LowGasOnNestedTokenDoesNotProduceFalseFailure() public {
        NestedToken nested = new NestedToken();
        vm.prank(admin);
        mandates.setTokenAllowed(address(nested), true);
        nested.mint(payer, 1_000 * ONE);
        vm.prank(payer);
        nested.approve(address(mandates), type(uint256).max);
        _assertNoFalseFailureAtGasEdge(MockToken(address(nested)));
    }

    /// Deterministic offline reproduction of the Polygon USDT0 finding (see ReservingProxy).
    function test_LowGasOnReservingProxyTokenDoesNotProduceFalseFailure() public {
        MockToken proxied = MockToken(address(new ReservingProxy(address(new MockToken(6)))));
        vm.prank(admin);
        mandates.setTokenAllowed(address(proxied), true);
        proxied.mint(payer, 1_000 * ONE);
        vm.prank(payer);
        proxied.approve(address(mandates), type(uint256).max);
        _assertNoFalseFailureAtGasEdge(proxied);
    }

    function _assertNoFalseFailureUnderLowGas(MockToken token, uint256 from, uint256 to, uint256 step) internal {
        (uint256[] memory ids, uint256[] memory amounts, bytes32[] memory refs) = _arrays(3);
        for (uint256 i; i < 3; ++i) {
            vm.prank(payer);
            ids[i] = mandates.createMandate(address(token), CAP, CAP, PERIOD, 0, uint40(block.timestamp + 365 days), 0);
            amounts[i] = CAP;
        }
        // Sweep gas limits: every outcome must be "all three charged" or a whole revert,
        // never a committed partial result with a payer wrongly reported as failed.
        uint256 successes;
        for (uint256 g = from; g < to; g += step) {
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            (bool ok, bytes memory ret) =
                address(mandates).call{gas: g}(abi.encodeCall(LoplyMandates.chargeBatch, (ids, amounts, refs)));
            if (ok) {
                if (abi.decode(ret, (uint256)) != 3) emit log_named_uint("partial success at gas", g);
                assertEq(abi.decode(ret, (uint256)), 3, "partial success under low gas");
                successes++;
            }
            vm.revertToState(snap);
        }
        assertGt(successes, 0, "sweep never reached enough gas");
    }

    /// The failure window is only tens of gas wide, right above the lowest gas limit that does not revert —
    /// exactly where a keeper's gas estimation lands. Find that edge by bisection, then check it gas by gas.
    function _assertNoFalseFailureAtGasEdge(MockToken token) internal {
        uint256[] memory ids = new uint256[](1);
        uint256[] memory amounts = new uint256[](1);
        bytes32[] memory refs = new bytes32[](1);
        vm.prank(payer);
        ids[0] = mandates.createMandate(address(token), CAP, CAP, PERIOD, 0, uint40(block.timestamp + 365 days), 0);
        amounts[0] = CAP;
        bytes memory data = abi.encodeCall(LoplyMandates.chargeBatch, (ids, amounts, refs));

        uint256 lo = 20_000;
        uint256 hi = 2_000_000;
        while (lo + 1 < hi) {
            uint256 mid = (lo + hi) / 2;
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            (bool ok,) = address(mandates).call{gas: mid}(data);
            vm.revertToState(snap);
            if (ok) hi = mid;
            else lo = mid;
        }
        for (uint256 g = hi; g < hi + 3_000; ++g) {
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            (bool ok, bytes memory ret) = address(mandates).call{gas: g}(data);
            if (ok && abi.decode(ret, (uint256)) != 1) {
                emit log_named_uint("payer reported failed at gas", g);
                fail();
                return;
            }
            vm.revertToState(snap);
        }
    }
}
