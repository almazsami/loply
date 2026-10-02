// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Nonces} from "@openzeppelin/contracts/utils/Nonces.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {Base} from "./Base.t.sol";
import {LoplyMandates} from "../src/LoplyMandates.sol";
import {
    PermitToken,
    Wallet1271,
    PlainDelegate,
    BadWallet1271,
    Delegate1271,
    ReentrantPermitToken
} from "./mocks/Tokens.sol";

/// @notice createMandateWithSig: a mandate the payer signed off-chain, sent and paid for by someone
///         else (ADR 0005, Polygon). Spec §4 `createMandateWithSig`.
contract CreateWithSigTest is Base {
    PermitToken internal pusd;
    address internal signer;
    uint256 internal signerKey;
    address internal relayer = makeAddr("relayer");

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    function setUp() public override {
        super.setUp();
        (signer, signerKey) = makeAddrAndKey("signer");
        pusd = new PermitToken();
        vm.prank(admin);
        mandates.setTokenAllowed(address(pusd), true);
        pusd.mint(signer, 1_000 * ONE);
    }

    // ------------------------------------------------------------------ helpers

    function _terms() internal view returns (LoplyMandates.MandateTerms memory) {
        return LoplyMandates.MandateTerms({
            token: address(pusd),
            price: CAP,
            capPerPeriod: 2 * CAP,
            period: PERIOD,
            maxCycles: 12,
            expiry: uint40(block.timestamp + 365 days),
            checkoutRef: CHECKOUT
        });
    }

    /// @dev Field by field, independent of the contract's struct encoding.
    function _digest(address who, LoplyMandates.MandateTerms memory t, uint256 nonce, uint256 deadline)
        internal
        view
        returns (bytes32)
    {
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "MandateAuthorization(address payer,address token,uint256 price,uint256 capPerPeriod,uint32 period,uint16 maxCycles,uint40 expiry,bytes32 checkoutRef,uint256 nonce,uint256 deadline)"
                ),
                who,
                t.token,
                t.price,
                t.capPerPeriod,
                uint256(t.period),
                uint256(t.maxCycles),
                uint256(t.expiry),
                t.checkoutRef,
                nonce,
                deadline
            )
        );
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("LoplyMandates"), keccak256("1"), block.chainid, address(mandates))
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }

    function _permit(uint256 key, address owner, uint256 value)
        internal
        view
        returns (LoplyMandates.PermitSig memory p)
    {
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash =
            keccak256(abi.encode(PERMIT_TYPEHASH, owner, address(mandates), value, pusd.nonces(owner), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", pusd.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        p = LoplyMandates.PermitSig({value: value, deadline: deadline, v: v, r: r, s: s});
    }

    function _noPermit() internal pure returns (LoplyMandates.PermitSig memory p) {}

    function _send(LoplyMandates.MandateTerms memory t, bytes memory sig, LoplyMandates.PermitSig memory p)
        internal
        returns (uint256)
    {
        return _sendAs(signer, t, 0, block.timestamp + 1 hours, sig, p);
    }

    function _sendAs(
        address who,
        LoplyMandates.MandateTerms memory t,
        uint256 nonce,
        uint256 deadline,
        bytes memory sig,
        LoplyMandates.PermitSig memory p
    ) internal returns (uint256) {
        vm.prank(relayer);
        return mandates.createMandateWithSig(who, t, nonce, deadline, sig, p);
    }

    function _signed(LoplyMandates.MandateTerms memory t) internal view returns (bytes memory) {
        return _sign(signerKey, _digest(signer, t, 0, block.timestamp + 1 hours));
    }

    // ------------------------------------------------------------------ happy paths

    function test_RelayerCreatesMandateForSignerWithPermit() public {
        LoplyMandates.MandateTerms memory t = _terms();
        vm.expectEmit(address(mandates));
        emit LoplyMandates.MandateCreated(1, signer, address(pusd), CAP, 2 * CAP, PERIOD, 12, t.expiry, CHECKOUT);
        uint256 id = _send(t, _signed(t), _permit(signerKey, signer, type(uint256).max));

        LoplyMandates.Mandate memory m = mandates.getMandate(id);
        assertEq(m.payer, signer, "payer is the signer, not the relayer");
        assertEq(m.capPerPeriod, 2 * CAP);
        assertEq(pusd.allowance(signer, address(mandates)), type(uint256).max);
        assertEq(mandates.nonces(signer), 1);
        assertEq(relayer.balance, 0);

        vm.prank(keeper);
        mandates.charge(id, CAP, REF);
        assertEq(pusd.balanceOf(treasury), CAP);
    }

    function test_FrontRunPermitDoesNotBlockCreation() public {
        LoplyMandates.MandateTerms memory t = _terms();
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        // Someone saw the permit in the mempool and submitted it first: ours now fails, allowance is set.
        pusd.permit(signer, address(mandates), p.value, p.deadline, p.v, p.r, p.s);
        uint256 id = _send(t, _signed(t), p);
        assertEq(mandates.getMandate(id).payer, signer);
    }

    function test_NoPermitWithExistingAllowance() public {
        vm.prank(signer);
        pusd.approve(address(mandates), CAP);
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 id = _send(t, _signed(t), _noPermit());
        assertEq(mandates.getMandate(id).payer, signer);
    }

    function test_TokenWithoutPermitFallsBackToAllowance() public {
        // MockToken has no permit(): the call reverts inside try and is ignored.
        (address p2, uint256 k2) = makeAddrAndKey("p2");
        fund(p2, 100 * ONE);
        LoplyMandates.MandateTerms memory t = _terms();
        t.token = address(usdt);
        bytes memory sig = _sign(k2, _digest(p2, t, 0, block.timestamp + 1 hours));
        LoplyMandates.PermitSig memory junk =
            LoplyMandates.PermitSig(1, 1, 27, bytes32(uint256(1)), bytes32(uint256(2)));
        uint256 id = _sendAs(p2, t, 0, block.timestamp + 1 hours, sig, junk);
        assertEq(mandates.getMandate(id).payer, p2);
    }

    function test_DeadlineEqualToNowIsAccepted() public {
        vm.prank(signer);
        pusd.approve(address(mandates), CAP);
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp;
        _sendAs(signer, t, 0, deadline, _sign(signerKey, _digest(signer, t, 0, deadline)), _noPermit());
        assertEq(mandates.mandateCount(), 1);
    }

    // ------------------------------------------------------------------ allowance

    function test_RevertsWithoutAllowance() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        vm.expectRevert(LoplyMandates.InsufficientAllowance.selector);
        _send(t, sig, _noPermit());
    }

    function test_RevertsWhenPermitBelowPrice() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, CAP - 1);
        vm.expectRevert(LoplyMandates.InsufficientAllowance.selector);
        _send(t, sig, p);
    }

    function test_AllowanceExactlyPriceIsEnough() public {
        LoplyMandates.MandateTerms memory t = _terms();
        _send(t, _signed(t), _permit(signerKey, signer, CAP));
        assertEq(mandates.mandateCount(), 1);
    }

    function test_PermitOfAnotherOwnerDoesNotHelp() public {
        (address other, uint256 otherKey) = makeAddrAndKey("other");
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory p = _permit(otherKey, other, type(uint256).max);
        vm.expectRevert(LoplyMandates.InsufficientAllowance.selector);
        _send(t, sig, p);
    }

    // ------------------------------------------------------------------ signature

    function test_RevertsOnSignatureOfAnotherKey() public {
        (, uint256 otherKey) = makeAddrAndKey("other");
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _sign(otherKey, _digest(signer, t, 0, block.timestamp + 1 hours));
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _send(t, sig, p);
    }

    function testFuzz_AnyChangedTermInvalidatesSignature(uint8 field, uint256 delta) public {
        delta = bound(delta, 1, 1_000);
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        uint256 deadline = block.timestamp + 1 hours;
        uint256 nonce;
        address who = signer;
        field = uint8(bound(field, 0, 9));
        if (field == 0) t.token = address(usdt);
        else if (field == 1) t.price += delta;
        else if (field == 2) t.capPerPeriod -= delta;
        else if (field == 3) t.period += uint32(delta);
        else if (field == 4) t.maxCycles += uint16(delta);
        else if (field == 5) t.expiry += uint40(delta);
        else if (field == 6) t.checkoutRef = bytes32(uint256(t.checkoutRef) ^ delta);
        else if (field == 7) nonce = delta;
        else if (field == 8) deadline += delta;
        else who = makeAddr("victim");
        vm.prank(signer);
        pusd.approve(address(mandates), type(uint256).max);
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(who, t, nonce, deadline, sig, _noPermit());
    }

    function test_SignatureIsSingleUse() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        _send(t, sig, _permit(signerKey, signer, type(uint256).max));
        vm.expectRevert(abi.encodeWithSelector(Nonces.InvalidAccountNonce.selector, signer, 1));
        _send(t, sig, _noPermit());
        assertEq(mandates.mandateCount(), 1);
    }

    function test_NextNonceWorksAfterFirst() public {
        LoplyMandates.MandateTerms memory t = _terms();
        _send(t, _signed(t), _permit(signerKey, signer, type(uint256).max));
        uint256 deadline = block.timestamp + 1 hours;
        _sendAs(signer, t, 1, deadline, _sign(signerKey, _digest(signer, t, 1, deadline)), _noPermit());
        assertEq(mandates.mandateCount(), 2);
    }

    function test_FutureNonceRejected() public {
        vm.prank(signer);
        pusd.approve(address(mandates), type(uint256).max);
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sign(signerKey, _digest(signer, t, 5, deadline));
        vm.expectRevert(abi.encodeWithSelector(Nonces.InvalidAccountNonce.selector, signer, 0));
        _sendAs(signer, t, 5, deadline, sig, _noPermit());
    }

    function test_RevertsAfterDeadline() public {
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sign(signerKey, _digest(signer, t, 0, deadline));
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        vm.warp(deadline + 1);
        vm.expectRevert(LoplyMandates.SignatureExpired.selector);
        _sendAs(signer, t, 0, deadline, sig, p);
    }

    function test_SignatureForAnotherChainRejected() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        vm.prank(signer);
        pusd.approve(address(mandates), type(uint256).max);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(signer, t, 0, block.timestamp + 1 hours, sig, _noPermit());
    }

    function test_SignatureForAnotherContractRejected() public {
        LoplyMandates other = new LoplyMandates(admin, keeper, guardian, treasury);
        vm.prank(admin);
        other.setTokenAllowed(address(pusd), true);
        vm.prank(signer);
        pusd.approve(address(other), type(uint256).max);
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t); // for `mandates`
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        other.createMandateWithSig(signer, t, 0, block.timestamp + 1 hours, sig, _noPermit());
    }

    function test_HighSSignatureRejected() public {
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, _digest(signer, t, 0, deadline));
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes memory malleable = abi.encodePacked(r, bytes32(n - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(signer, t, 0, deadline, malleable, p);
    }

    function test_ZeroPayerWithGarbageSignatureRejected() public {
        // A failed recovery yields address(0): it must never "match" a zero payer.
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory garbage = abi.encodePacked(bytes32(0), bytes32(0), uint8(27));
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(address(0), t, 0, block.timestamp + 1 hours, garbage, _noPermit());
    }

    function test_DigestMatchesFieldByFieldEncoding() public {
        // Pins the struct-encoding shortcut in the contract: a mismatch would make every wallet
        // signature invalid, so this is checked against an independent field-by-field hash.
        LoplyMandates.MandateTerms memory t = _terms();
        t.period = type(uint32).max;
        t.maxCycles = type(uint16).max;
        t.expiry = type(uint40).max;
        vm.prank(signer);
        pusd.approve(address(mandates), type(uint256).max);
        uint256 deadline = block.timestamp + 1 hours;
        _sendAs(signer, t, 0, deadline, _sign(signerKey, _digest(signer, t, 0, deadline)), _noPermit());
        assertEq(mandates.mandateCount(), 1);
    }

    // ------------------------------------------------------------------ wallets

    function test_Eip1271WalletSignatureAccepted() public {
        Wallet1271 wallet = new Wallet1271(signer);
        pusd.mint(address(wallet), 100 * ONE);
        vm.prank(signer);
        wallet.approve(address(pusd), address(mandates), type(uint256).max);
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sign(signerKey, _digest(address(wallet), t, 0, deadline));
        uint256 id = _sendAs(address(wallet), t, 0, deadline, sig, _noPermit());
        assertEq(mandates.getMandate(id).payer, address(wallet));
    }

    function test_Eip1271WalletRejectsForeignSignature() public {
        (, uint256 otherKey) = makeAddrAndKey("other");
        Wallet1271 wallet = new Wallet1271(signer);
        vm.prank(signer);
        wallet.approve(address(pusd), address(mandates), type(uint256).max);
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        bytes memory sig = _sign(otherKey, _digest(address(wallet), t, 0, deadline));
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(address(wallet), t, 0, deadline, sig, _noPermit());
    }

    function test_Eip7702DelegatedEoaKeyStillSigns() public {
        // An EOA delegated under EIP-7702 has code (0xef0100 || delegate) whose delegate may not speak
        // EIP-1271: its own key must still be accepted.
        PlainDelegate delegate = new PlainDelegate();
        vm.etch(signer, abi.encodePacked(hex"ef0100", address(delegate)));
        assertGt(signer.code.length, 0);
        LoplyMandates.MandateTerms memory t = _terms();
        vm.prank(signer);
        pusd.approve(address(mandates), type(uint256).max);
        uint256 id = _send(t, _signed(t), _noPermit());
        assertEq(mandates.getMandate(id).payer, signer);
    }

    // ------------------------------------------------------------------ shared rules

    function test_RevertsWhenPaused() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        vm.prank(guardian);
        mandates.pause();
        vm.expectRevert(Pausable.EnforcedPause.selector);
        _send(t, sig, p);
    }

    function test_SameTermRulesAsCreateMandate() public {
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        LoplyMandates.MandateTerms memory t = _terms();

        t.capPerPeriod = 2 * CAP + 1;
        bytes memory sig = _signed(t);
        vm.expectRevert(LoplyMandates.InvalidCap.selector);
        _send(t, sig, p);

        t = _terms();
        t.period = uint32(1 days - 1);
        sig = _signed(t);
        vm.expectRevert(LoplyMandates.PeriodTooShort.selector);
        _send(t, sig, p);

        t = _terms();
        t.price = 0;
        sig = _signed(t);
        vm.expectRevert(LoplyMandates.InvalidPrice.selector);
        _send(t, sig, p);

        t = _terms();
        t.expiry = uint40(block.timestamp);
        sig = _signed(t);
        vm.expectRevert(LoplyMandates.InvalidExpiry.selector);
        _send(t, sig, p);
    }

    function test_TokenNotAllowedIsCheckedBeforeCallingToken() public {
        // A token off the whitelist is never called: permit would run attacker code.
        PermitToken rogue = new PermitToken();
        LoplyMandates.MandateTerms memory t = _terms();
        t.token = address(rogue);
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, 1);
        vm.expectCall(address(rogue), abi.encodeWithSelector(IERC20Permit.permit.selector), 0);
        vm.expectRevert(LoplyMandates.TokenNotAllowed.selector);
        _send(t, sig, p);
    }

    function test_PayerCanCancelSponsoredMandate() public {
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 id = _send(t, _signed(t), _permit(signerKey, signer, type(uint256).max));
        vm.prank(signer);
        mandates.cancelByPayer(id);
        assertEq(uint8(status(id)), uint8(LoplyMandates.MandateStatus.Cancelled));
        vm.prank(relayer);
        vm.expectRevert(LoplyMandates.NotPayer.selector);
        mandates.updateCap(id, CAP);
    }
    // ------------------------------------------------------------------ from the security review (stage 5a)

    function test_NonceNotBurntOnRevert() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        vm.expectRevert(LoplyMandates.InsufficientAllowance.selector);
        _send(t, sig, _noPermit());
        assertEq(mandates.nonces(signer), 0, "a reverted call keeps the nonce");
        // The very same signature works once the allowance is there.
        _send(t, sig, _permit(signerKey, signer, type(uint256).max));
        assertEq(mandates.nonces(signer), 1);
    }

    function test_FrontRunnerCopyCreatesTheSameMandateOnce() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        uint256 deadline = block.timestamp + 1 hours;
        vm.prank(stranger);
        uint256 id = mandates.createMandateWithSig(signer, t, 0, deadline, sig, p);
        assertEq(mandates.getMandate(id).payer, signer, "the copy still makes the signer the payer");
        vm.expectRevert(abi.encodeWithSelector(Nonces.InvalidAccountNonce.selector, signer, 1));
        _send(t, sig, p);
        assertEq(mandates.mandateCount(), 1);
    }

    function test_GarbagePermitWithoutAllowanceRevertsAndKeepsNonce() public {
        LoplyMandates.MandateTerms memory t = _terms();
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory junk = LoplyMandates.PermitSig(
            type(uint256).max, block.timestamp + 1 hours, 27, bytes32(uint256(1)), bytes32(uint256(2))
        );
        vm.expectRevert(LoplyMandates.InsufficientAllowance.selector);
        _send(t, sig, junk);
        assertEq(mandates.nonces(signer), 0);
        _send(t, sig, _permit(signerKey, signer, type(uint256).max));
        assertEq(mandates.mandateCount(), 1);
    }

    function test_MisbehavingEip1271WalletsAreRejected() public {
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        for (uint8 mode; mode < 3; ++mode) {
            BadWallet1271 wallet = new BadWallet1271(mode);
            bytes memory sig = _sign(signerKey, _digest(address(wallet), t, 0, deadline));
            vm.expectRevert(LoplyMandates.InvalidSignature.selector);
            _sendAs(address(wallet), t, 0, deadline, sig, _noPermit());
        }
    }

    function test_Eip7702DelegateWith1271KeepsOwnKeyAndRejectsOthers() public {
        Delegate1271 delegate = new Delegate1271();
        vm.etch(signer, abi.encodePacked(hex"ef0100", address(delegate)));
        vm.prank(signer);
        pusd.approve(address(mandates), type(uint256).max);
        LoplyMandates.MandateTerms memory t = _terms();
        (, uint256 otherKey) = makeAddrAndKey("other");
        bytes memory foreign = _sign(otherKey, _digest(signer, t, 0, block.timestamp + 1 hours));
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _send(t, foreign, _noPermit());
        uint256 id = _send(t, _signed(t), _noPermit());
        assertEq(mandates.getMandate(id).payer, signer);
    }

    function test_CompactAndOverlongSignaturesRejected() public {
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 deadline = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, _digest(signer, t, 0, deadline));
        bytes32 vs = bytes32(uint256(s) | (uint256(v - 27) << 255));
        LoplyMandates.PermitSig memory p = _permit(signerKey, signer, type(uint256).max);
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(signer, t, 0, deadline, abi.encodePacked(r, vs), p); // 64 bytes, EIP-2098
        vm.expectRevert(LoplyMandates.InvalidSignature.selector);
        _sendAs(signer, t, 0, deadline, abi.encodePacked(r, s, v, uint8(0)), p); // 66 bytes
    }

    function test_StoredMandateHasExactlyTheSignedTerms() public {
        LoplyMandates.MandateTerms memory t = _terms();
        uint256 id = _send(t, _signed(t), _permit(signerKey, signer, type(uint256).max));
        LoplyMandates.Mandate memory m = mandates.getMandate(id);
        assertEq(m.payer, signer);
        assertEq(m.token, t.token);
        assertEq(m.price, t.price);
        assertEq(m.capPerPeriod, t.capPerPeriod);
        assertEq(m.period, t.period);
        assertEq(m.maxCycles, t.maxCycles);
        assertEq(m.expiry, t.expiry);
        assertEq(m.windowStart, 0);
        assertEq(m.cyclesDone, 0);
        assertEq(m.chargedInWindow, 0);
        assertEq(uint8(m.status), uint8(LoplyMandates.MandateStatus.Active));
    }

    function test_Eip712DomainIsWhatWalletsSign() public view {
        (bytes1 fields, string memory name, string memory version, uint256 chainId, address verifying, bytes32 salt,) =
            mandates.eip712Domain();
        assertEq(fields, hex"0f");
        assertEq(name, "LoplyMandates");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifying, address(mandates));
        assertEq(salt, bytes32(0));
    }

    function test_PermitCannotReenter() public {
        ReentrantPermitToken re = new ReentrantPermitToken();
        re.setTarget(address(mandates));
        re.mint(signer, 100 * ONE);
        vm.prank(admin);
        mandates.setTokenAllowed(address(re), true);
        LoplyMandates.MandateTerms memory t = _terms();
        t.token = address(re);
        bytes memory sig = _signed(t);
        LoplyMandates.PermitSig memory p = LoplyMandates.PermitSig(
            type(uint256).max, block.timestamp + 1 hours, 27, bytes32(uint256(1)), bytes32(uint256(2))
        );
        _send(t, sig, p);
        assertFalse(re.reentered(), "the guard stops a nested createMandate from the token");
        assertEq(mandates.mandateCount(), 1);
    }
}
