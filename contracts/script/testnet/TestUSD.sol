// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @notice Worthless testnet stand-in for USDT: 6 decimals like USDT on Polygon, anyone can mint.
///         Never deploy on a mainnet (TestnetGuard enforces it in the deploy script).
/// @dev Has a permit with the domain USDT0 uses on Polygon (`salt` = chain id, no chainId field;
///      research checkout-wallets-and-gas.md §1), so checkout signs on testnet exactly what it will
///      sign on mainnet. The backend uses it only where the real token has a permit (Amoy, not BSC).
contract TestUSD is ERC20 {
    bytes32 public constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");
    bytes32 public immutable DOMAIN_SEPARATOR;
    mapping(address owner => uint256) public nonces;

    error PermitExpired();
    error InvalidPermit();

    constructor() ERC20("Loply Test USD (worthless)", "tUSD") {
        DOMAIN_SEPARATOR = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,address verifyingContract,bytes32 salt)"),
                keccak256(bytes(name())),
                keccak256("1"),
                address(this),
                bytes32(block.chainid)
            )
        );
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice EIP-2612; like USDT0, deadline 0 means no expiry.
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
    {
        if (deadline != 0 && block.timestamp > deadline) revert PermitExpired();
        bytes32 structHash = keccak256(abi.encode(PERMIT_TYPEHASH, owner, spender, value, nonces[owner]++, deadline));
        address signer = ECDSA.recover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR, structHash)), v, r, s);
        if (signer != owner) revert InvalidPermit();
        _approve(owner, spender, value);
    }
}
