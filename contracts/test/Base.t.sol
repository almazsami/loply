// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {MockToken} from "./mocks/Tokens.sol";

abstract contract Base is Test {
    LoplyMandates internal mandates;
    MockToken internal usdt;

    address internal admin = makeAddr("admin");
    address internal keeper = makeAddr("keeper");
    address internal guardian = makeAddr("guardian");
    address internal treasury = makeAddr("treasury");
    address internal payer = makeAddr("payer");
    address internal stranger = makeAddr("stranger");

    uint256 internal constant ONE = 1e6; // 1 USDT with 6 decimals
    uint256 internal constant CAP = 5 * ONE;
    uint32 internal constant PERIOD = 25 days;
    bytes32 internal constant CHECKOUT = keccak256("checkout-1");
    bytes32 internal constant REF = keccak256("charge-1");

    function setUp() public virtual {
        vm.warp(1_790_000_000); // realistic 2026 timestamp, so lastChargedAt == 0 is distinguishable
        mandates = new LoplyMandates(admin, keeper, guardian, treasury);
        usdt = new MockToken(6);
        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), true);
        fund(payer, 1_000 * ONE);
    }

    function fund(address who, uint256 amount) internal {
        usdt.mint(who, amount);
        vm.prank(who);
        usdt.approve(address(mandates), type(uint256).max);
    }

    function create(uint16 maxCharges) internal returns (uint256) {
        return createFor(payer, CAP, maxCharges);
    }

    function createFor(address who, uint256 cap, uint16 maxCharges) internal returns (uint256 id) {
        vm.prank(who);
        id = mandates.createMandate(
            address(usdt), cap, cap, PERIOD, maxCharges, uint40(block.timestamp + 365 days), CHECKOUT
        );
    }

    function charge(uint256 id, uint256 amount) internal {
        vm.prank(keeper);
        mandates.charge(id, amount, REF);
    }

    function expectChargeRevert(uint256 id, uint256 amount, bytes4 err) internal {
        vm.expectRevert(err);
        vm.prank(keeper);
        mandates.charge(id, amount, REF);
    }

    function status(uint256 id) internal view returns (LoplyMandates.MandateStatus) {
        return mandates.getMandate(id).status;
    }
}
