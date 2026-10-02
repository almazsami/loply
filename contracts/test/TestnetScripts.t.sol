// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {DeployTestnet} from "../script/DeployTestnet.s.sol";
import {CreateTestMandate} from "../script/CreateTestMandate.s.sol";
import {TestCharge} from "../script/TestCharge.s.sol";
import {TestUSD} from "../script/testnet/TestUSD.sol";
import {TestnetGuard} from "../script/testnet/TestnetGuard.sol";

contract TestnetScriptsTest is Test {
    uint256 internal deployerKey = 0xA11CE;
    uint256 internal payerKey = 0xB0B;
    address internal keeper = vm.addr(0xC0DE);
    address internal guardian = makeAddr("guardian");
    address internal treasury = makeAddr("treasury");

    DeployTestnet internal deployScript = new DeployTestnet();
    CreateTestMandate internal mandateScript = new CreateTestMandate();
    TestCharge internal chargeScript = new TestCharge();
    uint256 internal keeperKey = 0xC0DE;

    function _deploy() internal returns (LoplyMandates, TestUSD) {
        return deployScript.deploy(deployerKey, keeper, guardian, treasury);
    }

    function test_deploy_setsRolesAndAllowsToken() public {
        vm.chainId(97);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        assertEq(mandates.owner(), vm.addr(deployerKey));
        assertEq(mandates.keeper(), keeper);
        assertEq(mandates.guardian(), guardian);
        assertEq(mandates.treasury(), treasury);
        assertTrue(mandates.tokenAllowed(address(token)));
        assertEq(token.decimals(), 6);
    }

    function test_deploy_worksOnAmoy() public {
        vm.chainId(80_002);
        (LoplyMandates mandates,) = _deploy();
        assertEq(mandates.owner(), vm.addr(deployerKey));
    }

    function test_deploy_refusesMainnets() public {
        uint256[4] memory mainnets = [uint256(1), 56, 137, 42_161];
        for (uint256 i; i < mainnets.length; ++i) {
            vm.chainId(mainnets[i]);
            vm.expectRevert(abi.encodeWithSelector(TestnetGuard.NotATestnet.selector, mainnets[i]));
            _deploy();
        }
    }

    function test_createMandate_isChargeable() public {
        vm.chainId(97);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        uint256 id = mandateScript.create(payerKey, mandates, token);

        LoplyMandates.Mandate memory m = mandates.getMandate(id);
        assertEq(m.payer, vm.addr(payerKey));
        assertEq(m.price, 4e6);
        assertEq(m.capPerPeriod, 8e6);
        assertEq(m.period, 25 days);
        (bool ok, LoplyMandates.Reason reason) = mandates.previewCharge(id, 4e6);
        assertTrue(ok);
        assertEq(uint8(reason), uint8(LoplyMandates.Reason.None));
    }

    function test_createMandate_refusesMainnet() public {
        vm.chainId(97);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        vm.chainId(56);
        vm.expectRevert(abi.encodeWithSelector(TestnetGuard.NotATestnet.selector, 56));
        mandateScript.create(payerKey, mandates, token);
    }

    function test_charge_movesMoneyToTreasury() public {
        vm.chainId(97);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        uint256 id = mandateScript.create(payerKey, mandates, token);
        chargeScript.charge(keeperKey, mandates, id, 4e6, "ref");
        assertEq(token.balanceOf(treasury), 4e6);
    }

    function test_charge_refusesWhatPreviewRejects() public {
        vm.chainId(97);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        uint256 id = mandateScript.create(payerKey, mandates, token);
        vm.expectRevert(
            abi.encodeWithSelector(TestCharge.ChargeWouldFail.selector, LoplyMandates.Reason.AmountAboveCap)
        );
        chargeScript.charge(keeperKey, mandates, id, 9e6, "ref");
    }

    function test_charge_refusesMainnet() public {
        vm.chainId(97);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        uint256 id = mandateScript.create(payerKey, mandates, token);
        vm.chainId(137);
        vm.expectRevert(abi.encodeWithSelector(TestnetGuard.NotATestnet.selector, 137));
        chargeScript.charge(keeperKey, mandates, id, 4e6, "ref");
    }

    function test_stray_refusesMainnet() public {
        vm.chainId(97);
        (, TestUSD token) = _deploy();
        vm.chainId(56);
        vm.expectRevert(abi.encodeWithSelector(TestnetGuard.NotATestnet.selector, 56));
        chargeScript.stray(payerKey, token, treasury, 1e6);
    }

    function test_fund_refusesMainnet() public {
        vm.chainId(56);
        vm.expectRevert(abi.encodeWithSelector(TestnetGuard.NotATestnet.selector, 56));
        chargeScript.fund(deployerKey, makeAddr("payer"), 1 ether);
    }

    function test_testUsdPermitUsesUsdt0Domain() public {
        vm.chainId(80_002);
        (LoplyMandates mandates, TestUSD token) = _deploy();
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,address verifyingContract,bytes32 salt)"),
                keccak256("Loply Test USD (worthless)"),
                keccak256("1"),
                address(token),
                bytes32(uint256(80_002))
            )
        );
        assertEq(token.DOMAIN_SEPARATOR(), expected);

        address owner = vm.addr(payerKey);
        bytes32 structHash =
            keccak256(abi.encode(token.PERMIT_TYPEHASH(), owner, address(mandates), 7, uint256(0), uint256(0)));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(payerKey, keccak256(abi.encodePacked("\x19\x01", expected, structHash)));
        token.permit(owner, address(mandates), 7, 0, v, r, s);
        assertEq(token.allowance(owner, address(mandates)), 7);
        assertEq(token.nonces(owner), 1);
        vm.expectRevert(TestUSD.InvalidPermit.selector);
        token.permit(owner, address(mandates), 7, 0, v, r, s); // nonce moved on
    }
}
