// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

/// @notice Roles and admin functions — spec §2, §4 "Админские", §8 scenarios 8, 10, 11, 12.
contract AdminTest is Base {
    // --- deployment -----------------------------------------------------------

    function test_ConstructorSetsRoles() public view {
        assertEq(mandates.owner(), admin);
        assertEq(mandates.keeper(), keeper);
        assertEq(mandates.guardian(), guardian);
        assertEq(mandates.treasury(), treasury);
    }

    function test_ConstructorRejectsZeroAddresses() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new LoplyMandates(address(0), keeper, guardian, treasury);
        vm.expectRevert(LoplyMandates.ZeroAddress.selector);
        new LoplyMandates(admin, address(0), guardian, treasury);
        vm.expectRevert(LoplyMandates.ZeroAddress.selector);
        new LoplyMandates(admin, keeper, address(0), treasury);
        vm.expectRevert(LoplyMandates.ZeroAddress.selector);
        new LoplyMandates(admin, keeper, guardian, address(0));
    }

    // --- keeper ---------------------------------------------------------------

    // Scenario 8
    function test_Scenario_OnlyKeeperCanCharge() public {
        uint256 id = create(0);
        address[4] memory others = [stranger, payer, admin, guardian];
        for (uint256 i; i < others.length; ++i) {
            vm.expectRevert(LoplyMandates.NotKeeper.selector);
            vm.prank(others[i]);
            mandates.charge(id, CAP, REF);

            uint256[] memory ids = new uint256[](1);
            uint256[] memory amounts = new uint256[](1);
            bytes32[] memory refs = new bytes32[](1);
            vm.expectRevert(LoplyMandates.NotKeeper.selector);
            vm.prank(others[i]);
            mandates.chargeBatch(ids, amounts, refs);
        }
    }

    // Scenario 10
    function test_Scenario_KeeperRotation() public {
        uint256 id = create(0);
        address newKeeper = makeAddr("newKeeper");
        vm.expectEmit(address(mandates));
        emit LoplyMandates.KeeperChanged(keeper, newKeeper);
        vm.prank(admin);
        mandates.setKeeper(newKeeper);

        vm.expectRevert(LoplyMandates.NotKeeper.selector);
        vm.prank(keeper);
        mandates.charge(id, CAP, REF);

        vm.prank(newKeeper);
        mandates.charge(id, CAP, REF);
        assertEq(usdt.balanceOf(treasury), CAP);
    }

    function test_KeeperCannotAdminister() public {
        vm.startPrank(keeper);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        mandates.setKeeper(keeper);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        mandates.proposeTreasury(keeper);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        mandates.setTokenAllowed(address(usdt), false);
        vm.expectRevert(LoplyMandates.NotGuardianOrOwner.selector);
        mandates.pause();
        vm.stopPrank();
    }

    function test_SetKeeperRejectsZero() public {
        vm.expectRevert(LoplyMandates.ZeroAddress.selector);
        vm.prank(admin);
        mandates.setKeeper(address(0));
    }

    // --- pause ----------------------------------------------------------------

    // Scenario 11
    function test_Scenario_PauseBlocksChargesNotPayerActions() public {
        uint256 id = create(0);
        vm.prank(guardian);
        mandates.pause();

        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(keeper);
        mandates.charge(id, CAP, REF);

        uint256[] memory ids = new uint256[](1);
        ids[0] = id;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = CAP;
        bytes32[] memory refs = new bytes32[](1);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        vm.prank(keeper);
        mandates.chargeBatch(ids, amounts, refs);

        vm.startPrank(payer);
        mandates.updateCap(id, ONE);
        mandates.cancelByPayer(id);
        vm.stopPrank();
    }

    function test_GuardianCanPauseButNotUnpause() public {
        vm.prank(guardian);
        mandates.pause();
        assertTrue(mandates.paused());
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, guardian));
        vm.prank(guardian);
        mandates.unpause();
        vm.prank(admin);
        mandates.unpause();
        assertFalse(mandates.paused());
    }

    function test_ChargesResumeAfterUnpause() public {
        uint256 id = create(0);
        vm.prank(admin);
        mandates.pause();
        vm.prank(admin);
        mandates.unpause();
        charge(id, CAP);
    }

    function test_StrangerCannotPause() public {
        vm.expectRevert(LoplyMandates.NotGuardianOrOwner.selector);
        vm.prank(stranger);
        mandates.pause();
    }

    function test_GuardianRotation() public {
        address newGuardian = makeAddr("newGuardian");
        vm.prank(admin);
        mandates.setGuardian(newGuardian);
        vm.expectRevert(LoplyMandates.NotGuardianOrOwner.selector);
        vm.prank(guardian);
        mandates.pause();
        vm.prank(newGuardian);
        mandates.pause();
    }

    // --- treasury -------------------------------------------------------------

    // Scenario 12: the recipient is never a call parameter; changing it takes 48 hours.
    function test_Scenario_TreasuryChangeRequiresTimelock() public {
        uint256 id = create(0);
        address newTreasury = makeAddr("newTreasury");

        vm.expectEmit(address(mandates));
        emit LoplyMandates.TreasuryProposed(newTreasury, block.timestamp + 48 hours);
        vm.prank(admin);
        mandates.proposeTreasury(newTreasury);

        vm.warp(block.timestamp + 48 hours - 1);
        vm.expectRevert(LoplyMandates.TimelockNotElapsed.selector);
        vm.prank(admin);
        mandates.executeTreasury();

        charge(id, CAP); // still goes to the old treasury during the timelock
        assertEq(usdt.balanceOf(treasury), CAP);

        vm.warp(block.timestamp + 1);
        vm.prank(admin);
        mandates.executeTreasury();
        assertEq(mandates.treasury(), newTreasury);
        assertEq(mandates.pendingTreasury(), address(0));

        vm.warp(block.timestamp + PERIOD);
        charge(id, CAP);
        assertEq(usdt.balanceOf(newTreasury), CAP);
    }

    function test_ChargeSignatureHasNoRecipient() public pure {
        // The only charge entry points; a recipient cannot be passed by construction.
        assertEq(LoplyMandates.charge.selector, bytes4(keccak256("charge(uint256,uint256,bytes32)")));
        assertEq(LoplyMandates.chargeBatch.selector, bytes4(keccak256("chargeBatch(uint256[],uint256[],bytes32[])")));
    }

    function test_TreasuryProposalCanBeCancelled() public {
        vm.startPrank(admin);
        mandates.proposeTreasury(stranger);
        mandates.cancelTreasuryProposal();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(LoplyMandates.NoPendingTreasury.selector);
        mandates.executeTreasury();
        vm.expectRevert(LoplyMandates.NoPendingTreasury.selector);
        mandates.cancelTreasuryProposal();
        vm.stopPrank();
        assertEq(mandates.treasury(), treasury);
    }

    function test_ReproposeRestartsTimelock() public {
        vm.prank(admin);
        mandates.proposeTreasury(stranger);
        vm.warp(block.timestamp + 47 hours);
        address other = makeAddr("other");
        vm.prank(admin);
        mandates.proposeTreasury(other);
        vm.warp(block.timestamp + 2 hours); // 49h since first, 2h since second
        vm.expectRevert(LoplyMandates.TimelockNotElapsed.selector);
        vm.prank(admin);
        mandates.executeTreasury();
    }

    function test_ReproposeEmitsCancellationOfPrevious() public {
        vm.prank(admin);
        mandates.proposeTreasury(stranger);
        address other = makeAddr("other");
        vm.expectEmit(address(mandates));
        emit LoplyMandates.TreasuryProposalCancelled(stranger);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.TreasuryProposed(other, block.timestamp + 48 hours);
        vm.prank(admin);
        mandates.proposeTreasury(other);
        assertEq(mandates.pendingTreasury(), other);
    }

    function test_GuardianCanVetoTreasuryChange() public {
        vm.prank(admin);
        mandates.proposeTreasury(stranger);
        vm.expectEmit(address(mandates));
        emit LoplyMandates.TreasuryProposalCancelled(stranger);
        vm.prank(guardian);
        mandates.cancelTreasuryProposal();
        vm.warp(block.timestamp + 48 hours);
        vm.expectRevert(LoplyMandates.NoPendingTreasury.selector);
        vm.prank(admin);
        mandates.executeTreasury();
        assertEq(mandates.treasury(), treasury);
    }

    function test_StrangerAndKeeperCannotCancelTreasuryProposal() public {
        vm.prank(admin);
        mandates.proposeTreasury(stranger);
        vm.expectRevert(LoplyMandates.NotGuardianOrOwner.selector);
        vm.prank(stranger);
        mandates.cancelTreasuryProposal();
        vm.expectRevert(LoplyMandates.NotGuardianOrOwner.selector);
        vm.prank(keeper);
        mandates.cancelTreasuryProposal();
    }

    function test_TreasuryCannotBeZeroOrSelf() public {
        vm.startPrank(admin);
        vm.expectRevert(LoplyMandates.ZeroAddress.selector);
        mandates.proposeTreasury(address(0));
        vm.expectRevert(LoplyMandates.InvalidTreasury.selector);
        mandates.proposeTreasury(address(mandates));
        vm.stopPrank();
    }

    // --- tokens ---------------------------------------------------------------

    function test_TokenWhitelistOnlyAdmin() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        mandates.setTokenAllowed(stranger, true);
        vm.expectRevert(LoplyMandates.ZeroAddress.selector);
        vm.prank(admin);
        mandates.setTokenAllowed(address(0), true);
    }

    // --- ownership --------------------------------------------------------------

    function test_OwnershipTransferIsTwoStep() public {
        address newAdmin = makeAddr("newAdmin");
        vm.prank(admin);
        mandates.transferOwnership(newAdmin);
        assertEq(mandates.owner(), admin);
        vm.prank(newAdmin);
        mandates.acceptOwnership();
        assertEq(mandates.owner(), newAdmin);
    }

    function test_RenounceOwnershipDisabled() public {
        vm.expectRevert(LoplyMandates.RenounceDisabled.selector);
        vm.prank(admin);
        mandates.renounceOwnership();
        assertEq(mandates.owner(), admin);
    }
}
