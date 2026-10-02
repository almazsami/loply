// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LoplyMandates} from "../../src/LoplyMandates.sol";

interface IPermitToken {
    function nonces(address owner) external view returns (uint256);
    function DOMAIN_SEPARATOR() external view returns (bytes32);
}

/// @notice createMandateWithSig with the real Polygon permit tokens on a mainnet fork (read-only,
///         local). Skipped unless POLYGON_RPC_URL is set. ADR 0005: the client pays no gas on Polygon.
///         The permit digest is built from the domain each token documents, not read from the token,
///         so a wrong domain assumption (USDT0 uses `salt`, no chainId) fails here, not in a wallet.
abstract contract RealPermitFork is Test {
    LoplyMandates internal mandates;
    IERC20 internal token;
    address internal payer;
    uint256 internal payerKey;
    address internal keeper = makeAddr("keeper");
    address internal treasury = makeAddr("treasury");
    address internal relayer = makeAddr("relayer");

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    function _token() internal pure virtual returns (address);
    /// @dev The token's EIP-712 domain separator, computed from its documented domain.
    function _domain() internal view virtual returns (bytes32);

    function setUp() public {
        string memory url = vm.envOr("POLYGON_RPC_URL", string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url);
        token = IERC20(_token());
        (payer, payerKey) = makeAddrAndKey("fork-payer");
        address admin = makeAddr("admin");
        mandates = new LoplyMandates(admin, keeper, makeAddr("guardian"), treasury);
        vm.prank(admin);
        mandates.setTokenAllowed(address(token), true);
        deal(address(token), payer, 100e6);
    }

    function test_Fork_DocumentedDomainMatchesToken() public view {
        assertEq(IPermitToken(address(token)).DOMAIN_SEPARATOR(), _domain());
    }

    function test_Fork_SponsoredMandateWithPermitThenCharge() public {
        LoplyMandates.MandateTerms memory t = LoplyMandates.MandateTerms({
            token: address(token),
            price: 4e6,
            capPerPeriod: 8e6,
            period: 25 days,
            maxCycles: 0,
            expiry: uint40(block.timestamp + 365 days),
            checkoutRef: keccak256("fork-checkout")
        });
        uint256 deadline = block.timestamp + 30 minutes;
        bytes memory sig = _signMandate(t, deadline);
        LoplyMandates.PermitSig memory p = _signPermit(type(uint256).max, deadline);

        uint256 gasBefore = gasleft();
        vm.prank(relayer);
        uint256 id = mandates.createMandateWithSig(payer, t, 0, deadline, sig, p);
        emit log_named_uint("createMandateWithSig gas (call only)", gasBefore - gasleft());

        assertEq(mandates.getMandate(id).payer, payer);
        assertEq(token.allowance(payer, address(mandates)), type(uint256).max, "permit went through");
        vm.prank(keeper);
        mandates.charge(id, 4e6, bytes32("r1"));
        assertEq(token.balanceOf(treasury), 4e6);
    }

    function _signMandate(LoplyMandates.MandateTerms memory t, uint256 deadline) internal view returns (bytes memory) {
        bytes32 structHash =
            keccak256(abi.encode(mandates.MANDATE_AUTHORIZATION_TYPEHASH(), payer, t, uint256(0), deadline));
        (, string memory name, string memory version, uint256 chainId, address verifying,,) = mandates.eip712Domain();
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256(bytes(name)),
                keccak256(bytes(version)),
                chainId,
                verifying
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(payerKey, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        return abi.encodePacked(r, s, v);
    }

    function _signPermit(uint256 value, uint256 deadline) internal view returns (LoplyMandates.PermitSig memory) {
        uint256 nonce = IPermitToken(address(token)).nonces(payer);
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, payer, address(mandates), value, nonce, deadline));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(payerKey, keccak256(abi.encodePacked("\x19\x01", _domain(), structHash)));
        return LoplyMandates.PermitSig({value: value, deadline: deadline, v: v, r: r, s: s});
    }
}

contract PolygonUsdcPermitForkTest is RealPermitFork {
    function _token() internal pure override returns (address) {
        return 0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359; // USDC (Circle), ADR 0004
    }

    /// @dev Standard domain: name "USD Coin", version "2" (docs/research/checkout-wallets-and-gas.md §1).
    function _domain() internal view override returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("USD Coin"),
                keccak256("2"),
                block.chainid,
                _token()
            )
        );
    }
}

contract PolygonUsdt0PermitForkTest is RealPermitFork {
    function _token() internal pure override returns (address) {
        return 0xc2132D05D31c914a87C6611C10748AEb04B58e8F; // USDT0, ADR 0004
    }

    /// @dev Non-standard: salt = chainId, no chainId field (https://docs.usdt0.to, research §1).
    function _domain() internal view override returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,address verifyingContract,bytes32 salt)"),
                keccak256("USDT0"),
                keccak256("1"),
                _token(),
                bytes32(block.chainid)
            )
        );
    }
}

/// @notice USDT on BNB Chain has no permit (research §1): createMandateWithSig must fall back to an
///         existing allowance and ignore a permit the token cannot take.
contract BscUsdtNoPermitForkTest is Test {
    function test_Fork_PermitlessTokenUsesAllowance() public {
        string memory url = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(url).length == 0) vm.skip(true);
        vm.createSelectFork(url);
        IERC20 usdt = IERC20(0x55d398326f99059fF775485246999027B3197955); // BSC-USD, ADR 0004
        (address payer, uint256 key) = makeAddrAndKey("fork-payer");
        address admin = makeAddr("admin");
        LoplyMandates mandates =
            new LoplyMandates(admin, makeAddr("keeper"), makeAddr("guardian"), makeAddr("treasury"));
        vm.prank(admin);
        mandates.setTokenAllowed(address(usdt), true);
        deal(address(usdt), payer, 100e18);
        vm.prank(payer);
        usdt.approve(address(mandates), type(uint256).max);

        LoplyMandates.MandateTerms memory t = LoplyMandates.MandateTerms({
            token: address(usdt),
            price: 4e18,
            capPerPeriod: 8e18,
            period: 25 days,
            maxCycles: 0,
            expiry: uint40(block.timestamp + 365 days),
            checkoutRef: keccak256("bsc-fork")
        });
        uint256 deadline = block.timestamp + 30 minutes;
        bytes32 structHash =
            keccak256(abi.encode(mandates.MANDATE_AUTHORIZATION_TYPEHASH(), payer, t, uint256(0), deadline));
        bytes32 domain = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("LoplyMandates"),
                keccak256("1"),
                block.chainid,
                address(mandates)
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        LoplyMandates.PermitSig memory junk =
            LoplyMandates.PermitSig(type(uint256).max, deadline, 27, bytes32(uint256(1)), bytes32(uint256(2)));
        vm.prank(makeAddr("relayer"));
        uint256 id = mandates.createMandateWithSig(payer, t, 0, deadline, abi.encodePacked(r, s, v), junk);
        assertEq(mandates.getMandate(id).payer, payer);
    }
}
