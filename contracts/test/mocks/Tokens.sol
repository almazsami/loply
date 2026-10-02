// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @dev Well-behaved ERC-20 with configurable decimals.
contract MockToken is ERC20 {
    uint8 private immutable _decimals;

    constructor(uint8 decimals_) ERC20("Mock USD", "mUSD") {
        _decimals = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _decimals;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Ethereum-USDT style: transfer/transferFrom return nothing and revert on failure.
contract NoReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(allowance[from][msg.sender] >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// @dev Returns false instead of reverting on failure.
contract FalseReturnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (allowance[from][msg.sender] < amount || balanceOf[from] < amount) return false;
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// @dev Issuer-style freeze list, like Tether's blacklist.
contract BlacklistToken is MockToken {
    mapping(address => bool) public blacklisted;

    constructor() MockToken(6) {}

    function setBlacklisted(address who, bool value) external {
        blacklisted[who] = value;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blacklisted[from] && !blacklisted[to], "blacklisted");
        super._update(from, to, value);
    }
}

/// @dev Burns all gas it is given, to emulate a transaction running out of gas inside the token.
contract GasBurnerToken is MockToken {
    constructor() MockToken(6) {}

    function transferFrom(address, address, uint256) public pure override returns (bool) {
        while (true) {}
        return true;
    }
}

interface IReenterTarget {
    function charge(uint256, uint256, bytes32) external;
    function cancelByPayer(uint256) external;
}

interface ITransferHook {
    function onTransferFrom() external;
}

/// @dev Calls back into the mandates contract from inside transferFrom, either directly
///      or through a hook on the payer (ERC-777 style), and can fail the transfer afterwards.
contract ReentrantToken is MockToken {
    IReenterTarget public target;
    bytes public callData;
    bool public reenterSucceeded;
    bool public hookPayer;
    bool public failAfterCallback;

    constructor() MockToken(6) {}

    function arm(IReenterTarget target_, bytes calldata callData_) external {
        target = target_;
        callData = callData_;
    }

    function armPayerHook(bool failAfter) external {
        hookPayer = true;
        failAfterCallback = failAfter;
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (hookPayer) {
            ITransferHook(from).onTransferFrom();
        } else if (address(target) != address(0)) {
            (bool ok,) = address(target).call(callData);
            reenterSucceeded = ok;
        }
        if (failAfterCallback) return false;
        return super.transferFrom(from, to, value);
    }
}

/// @dev A smart-contract wallet payer that tries to cancel its mandate while being charged.
contract HookedPayer is ITransferHook {
    IReenterTarget public immutable mandates;
    uint256 public mandateId;
    bool public cancelSucceeded;

    constructor(IReenterTarget mandates_) {
        mandates = mandates_;
    }

    function setMandate(uint256 id) external {
        mandateId = id;
    }

    function onTransferFrom() external {
        try mandates.cancelByPayer(mandateId) {
            cancelSucceeded = true;
        } catch {}
    }

    function call(address to, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = to.call(data);
        require(ok, "call failed");
        return ret;
    }
}

/// @dev Keeps balances in a separate ledger contract, so transferFrom makes a nested external call —
///      like proxied tokens (Polygon USDT0) whose logic runs one call frame deeper.
contract NestedLedger {
    mapping(address => uint256) public balanceOf;
    address public immutable token;

    constructor() {
        token = msg.sender;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function move(address from, address to, uint256 amount) external {
        require(msg.sender == token, "only token");
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract NestedToken {
    NestedLedger public immutable ledger = new NestedLedger();
    mapping(address => mapping(address => uint256)) public allowance;

    function balanceOf(address who) external view returns (uint256) {
        return ledger.balanceOf(who);
    }

    function mint(address to, uint256 amount) external {
        ledger.mint(to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "allowance");
        allowance[from][msg.sender] -= amount;
        ledger.move(from, to, amount);
        return true;
    }
}

/// @dev Proxy that keeps 5000 gas for itself when delegating (post-call bookkeeping), then bubbles
///      the result. An out-of-gas inside the implementation therefore returns plenty of gas to the
///      caller — the pattern that defeated a pure "1/64 gas left" out-of-gas check on Polygon USDT0.
contract ReservingProxy {
    address public immutable implementation;

    constructor(address implementation_) {
        implementation = implementation_;
    }

    fallback() external {
        address impl = implementation;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let ok := delegatecall(sub(gas(), 5000), impl, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(ok) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}

/// @dev EIP-2612 token with the standard domain (like USDC on Polygon).
contract PermitToken is ERC20Permit {
    constructor() ERC20("Permit USD", "pUSD") ERC20Permit("Permit USD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Contract wallet answering EIP-1271 for signatures of its owner key.
contract Wallet1271 {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address recovered,,) = ECDSA.tryRecoverCalldata(hash, signature);
        return recovered == owner ? this.isValidSignature.selector : bytes4(0xffffffff);
    }

    function approve(address token, address spender, uint256 amount) external {
        require(msg.sender == owner, "owner");
        IERC20(token).approve(spender, amount);
    }
}

/// @dev Code an EIP-7702 delegate might have: no EIP-1271 at all.
contract PlainDelegate {
    function ping() external pure returns (uint256) {
        return 1;
    }
}

/// @dev EIP-1271 wallets that misbehave: revert, answer garbage, or burn all gas.
contract BadWallet1271 {
    uint8 public immutable mode; // 0 revert, 1 garbage, 2 burn gas

    constructor(uint8 mode_) {
        mode = mode_;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        if (mode == 0) revert("no");
        if (mode == 1) {
            assembly ("memory-safe") {
                mstore(0, 0x1626ba7e00000000000000000000000000000000000000000000000000000000)
                return(0, 3) // too short to be a valid answer
            }
        }
        uint256 x;
        while (gasleft() > 1000) x++;
        return bytes4(uint32(x));
    }
}

/// @dev EIP-7702 delegate that speaks EIP-1271 for the delegating EOA's own key only.
contract Delegate1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        (address recovered,,) = ECDSA.tryRecoverCalldata(hash, signature);
        return recovered == address(this) ? this.isValidSignature.selector : bytes4(0xffffffff);
    }
}

interface ICreateMandate {
    function createMandate(address, uint256, uint256, uint32, uint16, uint40, bytes32) external returns (uint256);
}

/// @dev Whitelisted token whose permit tries to re-enter the mandates contract.
contract ReentrantPermitToken is ERC20 {
    address public target;
    bool public reentered;

    constructor() ERC20("Reentrant", "RE") {}

    function setTarget(address t) external {
        target = t;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function permit(address owner, address spender, uint256 value, uint256, uint8, bytes32, bytes32) external {
        _approve(owner, spender, value);
        try ICreateMandate(target)
            .createMandate(address(this), 1, 1, 1 days, 0, uint40(block.timestamp + 1 days), 0) returns (
            uint256
        ) {
            reentered = true;
        } catch {}
    }
}
