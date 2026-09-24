// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {MockToken} from "./mocks/Tokens.sol";

/// @dev Drives random sequences of payer / keeper / admin actions and records ghost state.
contract Handler is Test {
    LoplyMandates internal mandates;
    MockToken internal usdt;
    address internal keeper;
    address internal admin;

    address[] public payers;
    uint256[] public ids;

    // ghost state
    uint256 public ghostCharged;
    mapping(uint256 => uint256) public ghostChargesOf;
    uint256 public violations; // incremented on any per-call property breach

    constructor(LoplyMandates mandates_, MockToken usdt_, address keeper_, address admin_) {
        mandates = mandates_;
        usdt = usdt_;
        keeper = keeper_;
        admin = admin_;
        for (uint256 i; i < 4; ++i) {
            address p = makeAddr(string(abi.encodePacked("payer", i)));
            payers.push(p);
            usdt.mint(p, 1_000_000e6);
            vm.prank(p);
            usdt.approve(address(mandates), type(uint256).max);
        }
    }

    function idsLength() external view returns (uint256) {
        return ids.length;
    }

    function create(uint256 payerSeed, uint96 cap, uint32 period, uint16 maxCharges, uint32 ttl) external {
        address p = payers[payerSeed % payers.length];
        cap = uint96(bound(cap, 1, 1_000e6));
        period = uint32(bound(period, 1 days, 60 days));
        maxCharges = uint16(bound(maxCharges, 0, 5));
        ttl = uint32(bound(ttl, 1, 400 days));
        vm.prank(p);
        try mandates.createMandate(address(usdt), cap, period, maxCharges, uint40(block.timestamp + ttl), 0) returns (
            uint256 id
        ) {
            ids.push(id);
        } catch {}
    }

    function charge(uint256 idSeed, uint256 amount) external {
        if (ids.length == 0) return;
        uint256 id = ids[idSeed % ids.length];
        LoplyMandates.Mandate memory before = mandates.getMandate(id);
        amount = bound(amount, 0, uint256(before.maxAmountPerCharge) + 1);
        uint256 treasuryBefore = usdt.balanceOf(mandates.treasury());

        vm.prank(keeper);
        try mandates.charge(id, amount, 0) {
            LoplyMandates.Mandate memory afterCharge = mandates.getMandate(id);
            // properties checked on every successful charge
            if (amount > before.maxAmountPerCharge) violations++;
            if (before.lastChargedAt != 0 && block.timestamp < uint256(before.lastChargedAt) + before.period) {
                violations++;
            }
            if (block.timestamp >= before.expiry) violations++;
            if (before.status != LoplyMandates.MandateStatus.Active) violations++;
            if (afterCharge.chargesDone != before.chargesDone + 1) violations++;
            if (usdt.balanceOf(mandates.treasury()) != treasuryBefore + amount) violations++;
            ghostCharged += amount;
            ghostChargesOf[id]++;
        } catch {
            // a failed charge must leave the mandate untouched
            LoplyMandates.Mandate memory afterFail = mandates.getMandate(id);
            if (keccak256(abi.encode(afterFail)) != keccak256(abi.encode(before))) violations++;
        }
    }

    function chargeBatch(uint256 seed, uint8 n) external {
        if (ids.length == 0) return;
        n = uint8(bound(n, 1, 8));
        uint256[] memory batchIds = new uint256[](n);
        uint256[] memory amounts = new uint256[](n);
        bytes32[] memory refs = new bytes32[](n);
        uint256[] memory doneBefore = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            batchIds[i] = ids[uint256(keccak256(abi.encode(seed, i))) % ids.length];
            amounts[i] = bound(uint256(keccak256(abi.encode(seed, i, "a"))), 1, 1_000e6);
            doneBefore[i] = mandates.getMandate(batchIds[i]).chargesDone;
        }
        uint256 treasuryBefore = usdt.balanceOf(mandates.treasury());
        vm.recordLogs();
        vm.prank(keeper);
        try mandates.chargeBatch(batchIds, amounts, refs) returns (uint256) {
            // Sum of Charged events must equal what reached the treasury.
            uint256 sum;
            bytes32 sig = LoplyMandates.Charged.selector;
            Log[] memory logs = _logs();
            for (uint256 i; i < logs.length; ++i) {
                if (logs[i].emitter == address(mandates) && logs[i].topics[0] == sig) {
                    (,, uint256 amt,) = abi.decode(logs[i].data, (address, address, uint256, uint16));
                    sum += amt;
                    ghostChargesOf[uint256(logs[i].topics[1])]++;
                }
            }
            if (usdt.balanceOf(mandates.treasury()) != treasuryBefore + sum) violations++;
            ghostCharged += sum;
        } catch {}
    }

    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }

    function _logs() internal returns (Log[] memory out) {
        VmSafeLog[] memory raw = abi.decode(abi.encode(vm.getRecordedLogs()), (VmSafeLog[]));
        out = new Log[](raw.length);
        for (uint256 i; i < raw.length; ++i) {
            out[i] = Log(raw[i].topics, raw[i].data, raw[i].emitter);
        }
    }

    function cancel(uint256 idSeed) external {
        if (ids.length == 0) return;
        uint256 id = ids[idSeed % ids.length];
        vm.prank(mandates.getMandate(id).payer);
        try mandates.cancelByPayer(id) {} catch {}
    }

    function updateCap(uint256 idSeed, uint96 newCap) external {
        if (ids.length == 0) return;
        uint256 id = ids[idSeed % ids.length];
        newCap = uint96(bound(newCap, 1, 1_000e6));
        vm.prank(mandates.getMandate(id).payer);
        try mandates.updateCap(id, newCap) {} catch {}
    }

    function revokeOrRestoreApproval(uint256 payerSeed, bool restore) external {
        address p = payers[payerSeed % payers.length];
        vm.prank(p);
        usdt.approve(address(mandates), restore ? type(uint256).max : 0);
    }

    function togglePause(bool on) external {
        vm.prank(admin);
        if (on) {
            try mandates.pause() {} catch {}
        } else {
            try mandates.unpause() {} catch {}
        }
    }

    function warp(uint32 dt) external {
        vm.warp(block.timestamp + bound(dt, 1 hours, 40 days));
    }
}

struct VmSafeLog {
    bytes32[] topics;
    bytes data;
    address emitter;
}

/// @notice Money properties that must hold after any sequence of actions (spec §8, "свойства").
contract InvariantsTest is Test {
    LoplyMandates internal mandates;
    MockToken internal usdt;
    Handler internal handler;
    address internal treasury = makeAddr("treasury");

    function setUp() public {
        vm.warp(1_790_000_000);
        address admin = makeAddr("admin");
        address keeper = makeAddr("keeper");
        mandates = new LoplyMandates(admin, keeper, makeAddr("guardian"), treasury);
        usdt = new MockToken(6);
        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), true);
        handler = new Handler(mandates, usdt, keeper, admin);
        targetContract(address(handler));
    }

    /// No per-call property was ever broken: cap, period, expiry, status, counter, exact treasury credit.
    function invariant_NoPerChargeViolation() public view {
        assertEq(handler.violations(), 0);
    }

    /// Every token that left payers went to the treasury, and exactly the charged amount.
    function invariant_TreasuryHoldsExactlyWhatWasCharged() public view {
        assertEq(usdt.balanceOf(treasury), handler.ghostCharged());
    }

    /// The contract itself never holds funds.
    function invariant_ContractHoldsNoFunds() public view {
        assertEq(usdt.balanceOf(address(mandates)), 0);
    }

    /// Counters agree with observed charges and never exceed the limit.
    function invariant_CountersConsistent() public view {
        uint256 n = handler.idsLength();
        for (uint256 i; i < n; ++i) {
            uint256 id = handler.ids(i);
            LoplyMandates.Mandate memory m = mandates.getMandate(id);
            assertEq(m.chargesDone, handler.ghostChargesOf(id));
            if (m.maxCharges != 0) {
                assertLe(m.chargesDone, m.maxCharges);
                if (m.chargesDone == m.maxCharges) {
                    assertTrue(m.status != LoplyMandates.MandateStatus.Active);
                }
            }
        }
    }
}
