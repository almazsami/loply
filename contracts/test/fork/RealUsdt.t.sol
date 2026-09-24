// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LoplyMandates} from "../../src/LoplyMandates.sol";

/// @notice Runs the contract against the real USDT deployments on mainnet forks (read-only, local).
///         Skipped unless BSC_RPC_URL / POLYGON_RPC_URL are set. Spec §6: token behaviour is
///         verified on the real token code, not assumed.
abstract contract RealUsdtFork is Test {
    LoplyMandates internal mandates;
    IERC20 internal usdt;
    uint256 internal unit;

    address internal admin = makeAddr("admin");
    address internal keeper = makeAddr("keeper");
    address internal treasury = makeAddr("treasury");
    address internal payer = makeAddr("payer");

    function _rpcEnv() internal pure virtual returns (string memory);
    function _token() internal pure virtual returns (address);
    function _decimals() internal pure virtual returns (uint8);

    function setUp() public {
        string memory url = vm.envOr(_rpcEnv(), string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url);

        usdt = IERC20(_token());
        unit = 10 ** _decimals();
        mandates = new LoplyMandates(admin, keeper, makeAddr("guardian"), treasury);
        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), true);
        deal(address(usdt), payer, 100 * unit);
    }

    function _approve(address who, uint256 amount) internal returns (bool ok) {
        vm.prank(who);
        (ok,) = address(usdt).call(abi.encodeCall(IERC20.approve, (address(mandates), amount)));
    }

    function _create() internal returns (uint256 id) {
        vm.prank(payer);
        id = mandates.createMandate(
            address(usdt), 5 * unit, 5 * unit, 25 days, 0, uint40(block.timestamp + 365 days), 0
        );
    }

    function test_Fork_Decimals() public view {
        (bool ok, bytes memory ret) = address(usdt).staticcall(abi.encodeWithSignature("decimals()"));
        assertTrue(ok);
        assertEq(abi.decode(ret, (uint8)), _decimals());
    }

    function test_Fork_ChargeMovesRealTokens() public {
        assertTrue(_approve(payer, type(uint256).max));
        uint256 id = _create();
        vm.prank(keeper);
        mandates.charge(id, 5 * unit, bytes32("r1"));
        assertEq(usdt.balanceOf(treasury), 5 * unit);
        assertEq(usdt.balanceOf(payer), 95 * unit);

        vm.warp(block.timestamp + 25 days);
        vm.prank(keeper);
        mandates.charge(id, 5 * unit, bytes32("r2"));
        assertEq(usdt.balanceOf(treasury), 10 * unit);
    }

    function test_Fork_RevokedApprovalIsTransferFailed() public {
        _approve(payer, 0);
        uint256 id = _create();
        vm.expectRevert(LoplyMandates.TransferFailed.selector);
        vm.prank(keeper);
        mandates.charge(id, 5 * unit, bytes32("r1"));
    }

    function test_Fork_InsufficientBalanceIsTransferFailed() public {
        address poor = makeAddr("poor");
        deal(address(usdt), poor, 1);
        _approve(poor, type(uint256).max);
        vm.prank(poor);
        uint256 id = mandates.createMandate(
            address(usdt), 5 * unit, 5 * unit, 25 days, 0, uint40(block.timestamp + 365 days), 0
        );
        (bool ok, LoplyMandates.Reason r) = mandates.previewCharge(id, 5 * unit);
        assertFalse(ok);
        assertEq(uint8(r), uint8(LoplyMandates.Reason.InsufficientBalance));
        vm.expectRevert(LoplyMandates.TransferFailed.selector);
        vm.prank(keeper);
        mandates.charge(id, 5 * unit, bytes32("r1"));
    }

    /// Batch under tight gas (what gas estimation produces) must never report a payer as failed.
    function test_Fork_LowGasBatchNoFalseFailure() public {
        uint256[] memory ids = new uint256[](3);
        uint256[] memory amounts = new uint256[](3);
        bytes32[] memory refs = new bytes32[](3);
        for (uint256 i; i < 3; ++i) {
            address p = makeAddr(string(abi.encodePacked("fp", i)));
            deal(address(usdt), p, 100 * unit);
            _approve(p, type(uint256).max);
            vm.prank(p);
            ids[i] = mandates.createMandate(
                address(usdt), 5 * unit, 5 * unit, 25 days, 0, uint40(block.timestamp + 365 days), 0
            );
            amounts[i] = 5 * unit;
        }
        uint256 successes;
        for (uint256 g = 60_000; g < 400_000; g += 500) {
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            (bool ok, bytes memory ret) =
                address(mandates).call{gas: g}(abi.encodeCall(LoplyMandates.chargeBatch, (ids, amounts, refs)));
            if (ok) {
                uint256 n = abi.decode(ret, (uint256));
                if (n != 3) emit log_named_uint("partial success at gas", g);
                assertEq(n, 3, "partial success under low gas");
                successes++;
            }
            vm.revertToState(snap);
        }
        assertGt(successes, 0);
    }

    /// Spec §6 draft 1 claimed "USDT forbids changing a non-zero allowance to another non-zero value".
    /// That is Ethereum-mainnet USDT behaviour; this records what the real token here does.
    function test_Fork_NonZeroToNonZeroApprove() public {
        assertTrue(_approve(payer, 10 * unit));
        bool ok = _approve(payer, 20 * unit);
        emit log_named_string("non-zero -> non-zero approve", ok ? "allowed" : "REVERTS");
        assertTrue(ok, "token forbids non-zero -> non-zero approve: frontend must reset to 0 first");
        assertEq(usdt.allowance(payer, address(mandates)), 20 * unit);
    }

    /// Records whether transferFrom returns a bool (spec §6 draft 1 said "USDT does not return bool").
    function test_Fork_TransferFromReturnsBool() public {
        _approve(payer, type(uint256).max);
        vm.prank(address(mandates));
        (bool ok, bytes memory ret) =
            address(usdt).call(abi.encodeCall(IERC20.transferFrom, (payer, treasury, 1 * unit)));
        assertTrue(ok);
        assertEq(ret.length, 32, "transferFrom returns no bool on this token");
        assertTrue(abi.decode(ret, (bool)));
    }
}

contract BscUsdtForkTest is RealUsdtFork {
    function _rpcEnv() internal pure override returns (string memory) {
        return "BSC_RPC_URL";
    }

    function _token() internal pure override returns (address) {
        return 0x55d398326f99059fF775485246999027B3197955; // BSC-USD, verified 24.09.2026
    }

    function _decimals() internal pure override returns (uint8) {
        return 18;
    }
}

contract PolygonUsdtForkTest is RealUsdtFork {
    function _rpcEnv() internal pure override returns (string memory) {
        return "POLYGON_RPC_URL";
    }

    function _token() internal pure override returns (address) {
        return 0xc2132D05D31c914a87C6611C10748AEb04B58e8F; // USDT0, verified 24.09.2026
    }

    function _decimals() internal pure override returns (uint8) {
        return 6;
    }
}
