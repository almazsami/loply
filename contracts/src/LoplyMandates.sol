// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";

/// @title LoplyMandates
/// @notice Stores payer mandates for recurring stablecoin charges and executes them.
///         Funds always go to `treasury`; the keeper can only charge within a mandate.
/// @dev Spec: docs/specs/mandate-contract-spec.md (draft 2). Decisions: ADR 0001, ADR 0002.
contract LoplyMandates is Ownable2Step, Pausable, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    enum MandateStatus {
        None,
        Active,
        Cancelled,
        Exhausted
    }

    /// @dev Shared by previewCharge and ChargeFailed. Append only: backend decodes by index.
    enum Reason {
        None,
        Paused,
        MandateNotFound,
        MandateCancelled,
        ChargesExhausted,
        TokenNotAllowed,
        MandateExpired,
        TooEarly,
        ZeroAmount,
        AmountAboveCap,
        InsufficientBalance,
        InsufficientAllowance,
        TransferFailed
    }

    /// @dev Packed into three slots; a charge writes only slot 2.
    struct Mandate {
        // slot 1: read on charge
        address payer;
        uint96 maxAmountPerCharge;
        // slot 2: read and written on charge
        address token;
        uint40 lastChargedAt;
        uint32 period;
        uint16 chargesDone;
        MandateStatus status;
        // slot 3: read on charge
        uint40 expiry;
        uint16 maxCharges;
    }

    uint256 public constant MIN_PERIOD = 1 days;
    uint256 public constant MAX_BATCH = 50;
    uint256 public constant TREASURY_DELAY = 48 hours;
    /// @dev Gas that must be available before each token transfer. USDT transferFrom measured at up to
    ///      ~52k on BNB Chain and Polygon forks (cold treasury). With this reserve a transfer cannot run
    ///      out of gas inside the token, so a transfer failure is always the token's answer, never ours.
    uint256 public constant TRANSFER_GAS_RESERVE = 100_000;

    address public keeper;
    address public guardian;
    address public treasury;
    address public pendingTreasury;
    uint256 public pendingTreasuryEta;
    uint256 public mandateCount;

    mapping(address token => bool) public tokenAllowed;
    mapping(uint256 mandateId => Mandate) private _mandates;

    event MandateCreated(
        uint256 indexed mandateId,
        address indexed payer,
        address indexed token,
        uint256 maxAmountPerCharge,
        uint32 period,
        uint16 maxCharges,
        uint40 expiry,
        bytes32 checkoutRef
    );
    event Charged(
        uint256 indexed mandateId,
        address indexed payer,
        address token,
        address treasury,
        uint256 amount,
        uint16 chargesDone,
        bytes32 indexed chargeRef
    );
    event ChargeFailed(uint256 indexed mandateId, bytes32 indexed chargeRef, Reason reason);
    event MandateCancelled(uint256 indexed mandateId);
    event CapUpdated(uint256 indexed mandateId, uint256 oldCap, uint256 newCap);
    event KeeperChanged(address indexed previousKeeper, address indexed newKeeper);
    event GuardianChanged(address indexed previousGuardian, address indexed newGuardian);
    event TreasuryProposed(address indexed newTreasury, uint256 eta);
    event TreasuryProposalCancelled(address indexed cancelledTreasury);
    event TreasuryChanged(address indexed previousTreasury, address indexed newTreasury);
    event TokenAllowedSet(address indexed token, bool allowed);

    error NotKeeper();
    error NotPayer();
    error NotGuardianOrOwner();
    error ZeroAddress();
    error InvalidTreasury();
    error TokenNotAllowed();
    error InvalidCap();
    error PeriodTooShort();
    error InvalidExpiry();
    error MandateNotFound();
    error MandateNotActive();
    error MandateIsCancelled();
    error ChargesExhausted();
    error MandateExpired();
    error TooEarly();
    error ZeroAmount();
    error AmountAboveCap();
    error TransferFailed();
    error EmptyBatch();
    error BatchTooLarge();
    error LengthMismatch();
    error OutOfGas();
    error NoPendingTreasury();
    error TimelockNotElapsed();
    error RenounceDisabled();

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    constructor(address admin, address keeper_, address guardian_, address treasury_) Ownable(admin) {
        if (keeper_ == address(0) || guardian_ == address(0)) revert ZeroAddress();
        _checkTreasury(treasury_);
        keeper = keeper_;
        guardian = guardian_;
        treasury = treasury_;
        emit KeeperChanged(address(0), keeper_);
        emit GuardianChanged(address(0), guardian_);
        emit TreasuryChanged(address(0), treasury_);
    }

    // ---------------------------------------------------------------------
    // Payer
    // ---------------------------------------------------------------------

    /// @notice Creates a mandate. The payer must separately `approve` this contract in `token`.
    /// @param checkoutRef Opaque backend order reference; emitted only, not stored.
    function createMandate(
        address token,
        uint256 maxAmountPerCharge,
        uint32 period,
        uint16 maxCharges,
        uint40 expiry,
        bytes32 checkoutRef
    ) external whenNotPaused nonReentrant returns (uint256 mandateId) {
        if (!tokenAllowed[token]) revert TokenNotAllowed();
        _checkCap(maxAmountPerCharge);
        if (period < MIN_PERIOD) revert PeriodTooShort();
        if (expiry <= block.timestamp) revert InvalidExpiry();

        mandateId = ++mandateCount;
        _mandates[mandateId] = Mandate({
            payer: msg.sender,
            // forge-lint: disable-next-line(unsafe-typecast) bounded by _checkCap
            maxAmountPerCharge: uint96(maxAmountPerCharge),
            token: token,
            lastChargedAt: 0,
            period: period,
            chargesDone: 0,
            status: MandateStatus.Active,
            expiry: expiry,
            maxCharges: maxCharges
        });

        emit MandateCreated(mandateId, msg.sender, token, maxAmountPerCharge, period, maxCharges, expiry, checkoutRef);
    }

    /// @notice Terminally cancels a mandate. Works while paused.
    function cancelByPayer(uint256 mandateId) external nonReentrant {
        Mandate storage m = _activeMandateOfSender(mandateId);
        m.status = MandateStatus.Cancelled;
        emit MandateCancelled(mandateId);
    }

    /// @notice Changes the per-charge cap. Works while paused.
    function updateCap(uint256 mandateId, uint256 newCap) external nonReentrant {
        Mandate storage m = _activeMandateOfSender(mandateId);
        _checkCap(newCap);
        uint256 oldCap = m.maxAmountPerCharge;
        // forge-lint: disable-next-line(unsafe-typecast) bounded by _checkCap
        m.maxAmountPerCharge = uint96(newCap);
        emit CapUpdated(mandateId, oldCap, newCap);
    }

    // ---------------------------------------------------------------------
    // Keeper
    // ---------------------------------------------------------------------

    /// @notice Charges `amount` from the mandate payer to the treasury. Reverts with the specific reason.
    function charge(uint256 mandateId, uint256 amount, bytes32 chargeRef)
        external
        onlyKeeper
        whenNotPaused
        nonReentrant
    {
        Reason reason = _charge(mandateId, amount, chargeRef);
        if (reason != Reason.None) _revertWith(reason);
    }

    /// @notice Charges several mandates independently: a failed one emits ChargeFailed and does not
    ///         revert the others. Reverts as a whole only on malformed input or gas exhaustion.
    function chargeBatch(uint256[] calldata ids, uint256[] calldata amounts, bytes32[] calldata chargeRefs)
        external
        onlyKeeper
        whenNotPaused
        nonReentrant
        returns (uint256 succeeded)
    {
        uint256 n = ids.length;
        if (n == 0) revert EmptyBatch();
        if (n > MAX_BATCH) revert BatchTooLarge();
        if (amounts.length != n || chargeRefs.length != n) revert LengthMismatch();

        for (uint256 i; i < n; ++i) {
            Reason reason = _charge(ids[i], amounts[i], chargeRefs[i]);
            if (reason == Reason.None) {
                ++succeeded;
            } else {
                emit ChargeFailed(ids[i], chargeRefs[i], reason);
            }
        }
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function getMandate(uint256 mandateId) external view returns (Mandate memory) {
        return _mandates[mandateId];
    }

    /// @notice Free pre-flight check for the backend: ok == true iff `charge` would succeed now
    ///         (for tokens that behave per ERC-20 and are not blacklisting the parties).
    function previewCharge(uint256 mandateId, uint256 amount) external view returns (bool ok, Reason reason) {
        if (paused()) return (false, Reason.Paused);
        Mandate storage m = _mandates[mandateId];
        reason = _validate(m, amount);
        if (reason != Reason.None) return (false, reason);

        IERC20 token = IERC20(m.token);
        if (token.balanceOf(m.payer) < amount) return (false, Reason.InsufficientBalance);
        if (token.allowance(m.payer, address(this)) < amount) return (false, Reason.InsufficientAllowance);
        return (true, Reason.None);
    }

    // ---------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------

    /// @notice Immediate keeper rotation, e.g. on key compromise.
    function setKeeper(address newKeeper) external onlyOwner {
        if (newKeeper == address(0)) revert ZeroAddress();
        emit KeeperChanged(keeper, newKeeper);
        keeper = newKeeper;
    }

    function setGuardian(address newGuardian) external onlyOwner {
        if (newGuardian == address(0)) revert ZeroAddress();
        emit GuardianChanged(guardian, newGuardian);
        guardian = newGuardian;
    }

    /// @notice Starts a treasury change that can be executed after TREASURY_DELAY.
    function proposeTreasury(address newTreasury) external onlyOwner {
        _checkTreasury(newTreasury);
        address replaced = pendingTreasury;
        if (replaced != address(0)) emit TreasuryProposalCancelled(replaced);
        uint256 eta = block.timestamp + TREASURY_DELAY;
        pendingTreasury = newTreasury;
        pendingTreasuryEta = eta;
        emit TreasuryProposed(newTreasury, eta);
    }

    function executeTreasury() external onlyOwner {
        address newTreasury = pendingTreasury;
        if (newTreasury == address(0)) revert NoPendingTreasury();
        if (block.timestamp < pendingTreasuryEta) revert TimelockNotElapsed();
        emit TreasuryChanged(treasury, newTreasury);
        treasury = newTreasury;
        delete pendingTreasury;
        delete pendingTreasuryEta;
    }

    /// @notice Guardian can veto too: if the admin key is stolen, the 48h window is only useful
    ///         if someone other than the admin can stop the redirect.
    function cancelTreasuryProposal() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();
        address cancelled = pendingTreasury;
        if (cancelled == address(0)) revert NoPendingTreasury();
        delete pendingTreasury;
        delete pendingTreasuryEta;
        emit TreasuryProposalCancelled(cancelled);
    }

    /// @notice Whitelist is enforced both on creation and on every charge.
    function setTokenAllowed(address token, bool allowed) external onlyOwner {
        if (token == address(0)) revert ZeroAddress();
        tokenAllowed[token] = allowed;
        emit TokenAllowedSet(token, allowed);
    }

    /// @notice Guardian can only pause; unpausing is owner-only.
    function pause() external {
        if (msg.sender != guardian && msg.sender != owner()) revert NotGuardianOrOwner();
        _pause();
    }

    function unpause() external onlyOwner {
        _unpause();
    }

    /// @notice Disabled: without an owner the keeper could never be rotated again.
    function renounceOwnership() public pure override {
        revert RenounceDisabled();
    }

    // ---------------------------------------------------------------------
    // Internal
    // ---------------------------------------------------------------------

    /// @dev Never reverts on a mandate-level failure: returns the reason and leaves the mandate unchanged.
    ///      Reverts only with OutOfGas, so a gas-starved batch is not reported as payer failures.
    function _charge(uint256 mandateId, uint256 amount, bytes32 chargeRef) private returns (Reason) {
        Mandate storage m = _mandates[mandateId];
        Reason reason = _validate(m, amount);
        if (reason != Reason.None) return reason;

        // Effects before the external call (checks-effects-interactions).
        uint40 prevLastChargedAt = m.lastChargedAt;
        uint16 chargesDone = m.chargesDone + 1;
        // forge-lint: disable-next-line(unsafe-typecast) uint40 seconds last until year 36812
        m.lastChargedAt = uint40(block.timestamp);
        m.chargesDone = chargesDone;
        if (chargesDone == m.maxCharges) m.status = MandateStatus.Exhausted;

        if (!_pull(m.token, m.payer, amount)) {
            m.lastChargedAt = prevLastChargedAt;
            m.chargesDone = chargesDone - 1;
            m.status = MandateStatus.Active;
            return Reason.TransferFailed;
        }

        emit Charged(mandateId, m.payer, m.token, treasury, amount, chargesDone, chargeRef);
        return Reason.None;
    }

    /// @dev Moves `amount` from `payer` to the treasury. Returns false on a token-level failure,
    ///      reverts with OutOfGas if the failure was caused by the transaction running out of gas.
    function _pull(address token, address payer, uint256 amount) private returns (bool ok) {
        // A proxied token (Polygon USDT0) can run out of gas one frame deeper and still hand back more
        // than 1/64 of the gas, so the post-call check alone cannot tell "no gas" from "no money".
        uint256 gasBefore = gasleft();
        if (gasBefore < TRANSFER_GAS_RESERVE) revert OutOfGas();
        ok = IERC20(token).trySafeTransferFrom(payer, treasury, amount);
        // Second line of defence for tokens heavier than the reserve.
        if (!ok && gasleft() <= gasBefore / 63) revert OutOfGas();
    }

    /// @dev Order matters: it defines which error the backend sees. Mirrors spec §4, checks 1–8.
    function _validate(Mandate storage m, uint256 amount) private view returns (Reason) {
        MandateStatus status = m.status;
        if (status == MandateStatus.None) return Reason.MandateNotFound;
        if (status == MandateStatus.Cancelled) return Reason.MandateCancelled;
        if (status == MandateStatus.Exhausted) return Reason.ChargesExhausted;
        // Unlimited mandate hit the counter ceiling (~179 years of daily charges): stop, don't overflow.
        if (m.chargesDone == type(uint16).max) return Reason.ChargesExhausted;
        if (!tokenAllowed[m.token]) return Reason.TokenNotAllowed;
        if (block.timestamp >= m.expiry) return Reason.MandateExpired;
        uint256 last = m.lastChargedAt;
        if (last != 0 && block.timestamp < last + m.period) return Reason.TooEarly;
        if (amount == 0) return Reason.ZeroAmount;
        if (amount > m.maxAmountPerCharge) return Reason.AmountAboveCap;
        return Reason.None;
    }

    function _activeMandateOfSender(uint256 mandateId) private view returns (Mandate storage m) {
        m = _mandates[mandateId];
        if (m.status == MandateStatus.None) revert MandateNotFound();
        if (m.payer != msg.sender) revert NotPayer();
        if (m.status != MandateStatus.Active) revert MandateNotActive();
    }

    function _checkCap(uint256 cap) private pure {
        if (cap == 0 || cap > type(uint96).max) revert InvalidCap();
    }

    function _checkTreasury(address treasury_) private view {
        if (treasury_ == address(0)) revert ZeroAddress();
        if (treasury_ == address(this)) revert InvalidTreasury();
    }

    function _revertWith(Reason reason) private pure {
        if (reason == Reason.MandateNotFound) revert MandateNotFound();
        if (reason == Reason.MandateCancelled) revert MandateIsCancelled();
        if (reason == Reason.ChargesExhausted) revert ChargesExhausted();
        if (reason == Reason.TokenNotAllowed) revert TokenNotAllowed();
        if (reason == Reason.MandateExpired) revert MandateExpired();
        if (reason == Reason.TooEarly) revert TooEarly();
        if (reason == Reason.ZeroAmount) revert ZeroAmount();
        if (reason == Reason.AmountAboveCap) revert AmountAboveCap();
        revert TransferFailed();
    }
}
