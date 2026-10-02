// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title LoplyMandates
/// @notice Stores payer mandates for recurring stablecoin charges and executes them.
///         Funds always go to `treasury`; the keeper can only charge within a mandate.
/// @dev Spec: docs/specs/mandate-contract-spec.md (draft 4). Decisions: ADR 0001, ADR 0002, ADR 0003, ADR 0005.
contract LoplyMandates is Ownable2Step, Pausable, ReentrancyGuardTransient, EIP712, Nonces {
    using SafeERC20 for IERC20;

    /// @dev Exhaustion and expiry are conditions checked on charge, not statuses: the last cycle stays open
    ///      for top-ups, and a mandate past its last cycle can still be cancelled by the payer.
    enum MandateStatus {
        None,
        Active,
        Cancelled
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
        PeriodLimitExceeded,
        ZeroAmount,
        AmountAboveCap,
        InsufficientBalance,
        InsufficientAllowance,
        TransferFailed
    }

    /// @dev Packed into three slots. Period rule: the total charged within one window of `period` seconds,
    ///      opened by the first charge after the previous window elapsed, never exceeds `capPerPeriod`.
    struct Mandate {
        // slot 1: read on charge
        address payer;
        uint96 capPerPeriod; // max total charged within one period window
        // slot 2: read on charge, written when a new window opens
        address token;
        uint40 windowStart; // start of the current period window, 0 = never charged
        uint32 period;
        uint16 cyclesDone; // number of period windows opened so far
        MandateStatus status;
        // slot 3: read and written on charge
        uint96 chargedInWindow;
        uint96 price; // plan price the cap is bounded by
        uint40 expiry;
        uint16 maxCycles; // 0 = unlimited
    }

    /// @notice Terms of a mandate, as the payer signs them for createMandateWithSig.
    struct MandateTerms {
        address token;
        uint256 price;
        uint256 capPerPeriod;
        uint32 period;
        uint16 maxCycles;
        uint40 expiry;
        bytes32 checkoutRef;
    }

    /// @notice An EIP-2612 permit of `token` for this contract; v == 0 means "no permit, allowance exists".
    struct PermitSig {
        uint256 value;
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    bytes32 public constant MANDATE_AUTHORIZATION_TYPEHASH = keccak256(
        "MandateAuthorization(address payer,address token,uint256 price,uint256 capPerPeriod,uint32 period,uint16 maxCycles,uint40 expiry,bytes32 checkoutRef,uint256 nonce,uint256 deadline)"
    );

    uint256 public constant MIN_PERIOD = 1 days;
    uint256 public constant MAX_BATCH = 50;
    uint256 public constant TREASURY_DELAY = 48 hours;
    /// @dev Gas that must be available before each token transfer. USDT transferFrom measured at up to
    ///      ~52k on BNB Chain and Polygon forks (cold treasury). With this reserve a transfer cannot run
    ///      out of gas inside the token, so a transfer failure is always the token's answer, never ours.
    uint256 public constant TRANSFER_GAS_RESERVE = 100_000;
    uint256 public constant BPS = 10_000;
    uint256 public constant MIN_CAP_MULTIPLIER_BPS = 10_000;
    uint256 public constant MAX_CAP_MULTIPLIER_BPS = 50_000;

    /// @notice Upper bound of a mandate cap, as a multiple of its price (20_000 = 2x). Admin-configurable.
    uint256 public capMultiplierBps = 20_000;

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
        uint256 price,
        uint256 capPerPeriod,
        uint32 period,
        uint16 maxCycles,
        uint40 expiry,
        bytes32 checkoutRef
    );
    event Charged(
        uint256 indexed mandateId,
        address indexed payer,
        address token,
        address treasury,
        uint256 amount,
        uint16 cycle,
        uint256 chargedInWindow,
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
    event CapMultiplierSet(uint256 oldBps, uint256 newBps);

    error NotKeeper();
    error NotPayer();
    error NotGuardianOrOwner();
    error ZeroAddress();
    error InvalidTreasury();
    error TokenNotAllowed();
    error InvalidCap();
    error InvalidPrice();
    error InvalidMultiplier();
    error PeriodTooShort();
    error InvalidExpiry();
    error MandateNotFound();
    error MandateNotActive();
    error MandateIsCancelled();
    error ChargesExhausted();
    error MandateExpired();
    error PeriodLimitExceeded();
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
    error SignatureExpired();
    error InvalidSignature();
    error InsufficientAllowance();

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    constructor(address admin, address keeper_, address guardian_, address treasury_)
        Ownable(admin)
        EIP712("LoplyMandates", "1")
    {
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
        uint256 price,
        uint256 capPerPeriod,
        uint32 period,
        uint16 maxCycles,
        uint40 expiry,
        bytes32 checkoutRef
    ) external whenNotPaused nonReentrant returns (uint256 mandateId) {
        return _create(msg.sender, token, price, capPerPeriod, period, maxCycles, expiry, checkoutRef);
    }

    /// @notice Creates a mandate the payer signed off-chain (EIP-712), so that someone else pays the gas
    ///         (ADR 0005: we do on Polygon). Anyone may submit it: the signature fixes every term, and a
    ///         nonce makes it single-use. An optional EIP-2612 permit gives the allowance in the same
    ///         transaction; it runs in try/catch because anyone can submit a permit first, after which
    ///         ours fails while the allowance is already there. The mandate is only created if the
    ///         allowance covers one price: a sponsored mandate that can never be charged is burnt gas.
    function createMandateWithSig(
        address payer,
        MandateTerms calldata terms,
        uint256 nonce,
        uint256 deadline,
        bytes calldata signature,
        PermitSig calldata permit
    ) external whenNotPaused nonReentrant returns (uint256 mandateId) {
        if (block.timestamp > deadline) revert SignatureExpired();
        // Every field of MandateTerms is static, so encoding the struct gives exactly the words of its
        // fields in order, as EIP-712 hashStruct wants (pinned by a test against a field-by-field hash).
        bytes32 digest =
            _hashTypedDataV4(keccak256(abi.encode(MANDATE_AUTHORIZATION_TYPEHASH, payer, terms, nonce, deadline)));
        if (!_isValidPayerSignature(payer, digest, signature)) revert InvalidSignature();
        _useCheckedNonce(payer, nonce);

        // Checks and the mandate first: the token is called only once it is known to be whitelisted.
        mandateId = _create(
            payer,
            terms.token,
            terms.price,
            terms.capPerPeriod,
            terms.period,
            terms.maxCycles,
            terms.expiry,
            terms.checkoutRef
        );
        if (permit.v != 0) {
            try IERC20Permit(terms.token)
                .permit(payer, address(this), permit.value, permit.deadline, permit.v, permit.r, permit.s) {}
                catch {}
        }
        if (IERC20(terms.token).allowance(payer, address(this)) < terms.price) revert InsufficientAllowance();
    }

    /// @dev Shared by both ways of creating a mandate; the checks mirror spec §4.
    function _create(
        address payer,
        address token,
        uint256 price,
        uint256 capPerPeriod,
        uint32 period,
        uint16 maxCycles,
        uint40 expiry,
        bytes32 checkoutRef
    ) private returns (uint256 mandateId) {
        if (!tokenAllowed[token]) revert TokenNotAllowed();
        if (price == 0 || price > type(uint96).max) revert InvalidPrice();
        if (capPerPeriod < price || capPerPeriod > _maxCap(price)) revert InvalidCap();
        if (period < MIN_PERIOD) revert PeriodTooShort();
        if (expiry <= block.timestamp) revert InvalidExpiry();

        mandateId = ++mandateCount;
        _mandates[mandateId] = Mandate({
            payer: payer,
            // forge-lint: disable-next-line(unsafe-typecast) bounded by _maxCap
            capPerPeriod: uint96(capPerPeriod),
            token: token,
            windowStart: 0,
            period: period,
            cyclesDone: 0,
            status: MandateStatus.Active,
            chargedInWindow: 0,
            // forge-lint: disable-next-line(unsafe-typecast) checked above
            price: uint96(price),
            expiry: expiry,
            maxCycles: maxCycles
        });

        emit MandateCreated(mandateId, payer, token, price, capPerPeriod, period, maxCycles, expiry, checkoutRef);
    }

    /// @notice Terminally cancels a mandate. Works while paused.
    function cancelByPayer(uint256 mandateId) external nonReentrant {
        Mandate storage m = _activeMandateOfSender(mandateId);
        m.status = MandateStatus.Cancelled;
        emit MandateCancelled(mandateId);
    }

    /// @notice Changes the per-period cap within (0, price x multiplier]. Lowering below the price is
    ///         allowed (the backend then stops charging, ADR 0002). Works while paused.
    function updateCap(uint256 mandateId, uint256 newCap) external nonReentrant {
        Mandate storage m = _activeMandateOfSender(mandateId);
        if (newCap == 0 || newCap > _maxCap(m.price)) revert InvalidCap();
        uint256 oldCap = m.capPerPeriod;
        // forge-lint: disable-next-line(unsafe-typecast) bounded by _maxCap
        m.capPerPeriod = uint96(newCap);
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

    /// @notice Applies to caps set from now on; existing caps are not touched.
    function setCapMultiplier(uint256 newBps) external onlyOwner {
        if (newBps < MIN_CAP_MULTIPLIER_BPS || newBps > MAX_CAP_MULTIPLIER_BPS) revert InvalidMultiplier();
        emit CapMultiplierSet(capMultiplierBps, newBps);
        capMultiplierBps = newBps;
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
        uint40 prevWindowStart = m.windowStart;
        uint16 prevCycles = m.cyclesDone;
        uint96 prevCharged = m.chargedInWindow;
        uint96 windowTotal;
        if (_opensNewWindow(m)) {
            // forge-lint: disable-next-line(unsafe-typecast) uint40 seconds last until year 36812
            m.windowStart = uint40(block.timestamp);
            m.cyclesDone = prevCycles + 1;
            // forge-lint: disable-next-line(unsafe-typecast) amount <= capPerPeriod (uint96), checked in _validate
            windowTotal = uint96(amount);
        } else {
            // forge-lint: disable-next-line(unsafe-typecast) prevCharged + amount <= capPerPeriod, checked in _validate
            windowTotal = prevCharged + uint96(amount);
        }
        m.chargedInWindow = windowTotal;

        if (!_pull(m.token, m.payer, amount)) {
            m.windowStart = prevWindowStart;
            m.cyclesDone = prevCycles;
            m.chargedInWindow = prevCharged;
            return Reason.TransferFailed;
        }

        emit Charged(mandateId, m.payer, m.token, treasury, amount, m.cyclesDone, windowTotal, chargeRef);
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

    /// @dev Order matters: it defines which error the backend sees. Mirrors spec §4.
    function _validate(Mandate storage m, uint256 amount) private view returns (Reason) {
        MandateStatus status = m.status;
        if (status == MandateStatus.None) return Reason.MandateNotFound;
        if (status == MandateStatus.Cancelled) return Reason.MandateCancelled;
        if (!tokenAllowed[m.token]) return Reason.TokenNotAllowed;
        if (block.timestamp >= m.expiry) return Reason.MandateExpired;
        if (amount == 0) return Reason.ZeroAmount;
        uint256 cap = m.capPerPeriod;
        if (_opensNewWindow(m)) {
            uint256 cycles = m.cyclesDone;
            uint256 maxCycles = m.maxCycles;
            if (maxCycles != 0 && cycles >= maxCycles) return Reason.ChargesExhausted;
            // Unlimited mandate hit the counter ceiling (~179 years of daily cycles): stop, don't overflow.
            if (cycles == type(uint16).max) return Reason.ChargesExhausted;
            if (amount > cap) return Reason.AmountAboveCap;
        } else {
            if (amount > cap) return Reason.AmountAboveCap;
            uint256 charged = m.chargedInWindow;
            // The payer may have lowered the cap below what this window already took.
            if (charged >= cap || amount > cap - charged) return Reason.PeriodLimitExceeded;
        }
        return Reason.None;
    }

    function _opensNewWindow(Mandate storage m) private view returns (bool) {
        uint256 start = m.windowStart;
        return start == 0 || block.timestamp >= start + m.period;
    }

    /// @dev price x multiplier, clipped to what a uint96 cap can hold.
    function _maxCap(uint256 price) private view returns (uint256 maxCap) {
        maxCap = price * capMultiplierBps / BPS;
        if (maxCap > type(uint96).max) maxCap = type(uint96).max;
    }

    function _activeMandateOfSender(uint256 mandateId) private view returns (Mandate storage m) {
        m = _mandates[mandateId];
        if (m.status == MandateStatus.None) revert MandateNotFound();
        if (m.payer != msg.sender) revert NotPayer();
        if (m.status != MandateStatus.Active) revert MandateNotActive();
    }

    /// @dev The account's own key is always accepted, also for an EOA delegated under EIP-7702 (it has
    ///      code, and its delegate may not implement EIP-1271). Contract wallets answer via EIP-1271.
    function _isValidPayerSignature(address payer, bytes32 digest, bytes calldata signature)
        private
        view
        returns (bool)
    {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecoverCalldata(digest, signature);
        if (err == ECDSA.RecoverError.NoError && recovered == payer) return true;
        return payer.code.length != 0 && SignatureChecker.isValidERC1271SignatureNowCalldata(payer, digest, signature);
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
        if (reason == Reason.PeriodLimitExceeded) revert PeriodLimitExceeded();
        if (reason == Reason.ZeroAmount) revert ZeroAmount();
        if (reason == Reason.AmountAboveCap) revert AmountAboveCap();
        revert TransferFailed();
    }
}
