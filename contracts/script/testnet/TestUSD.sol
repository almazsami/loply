// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @notice Worthless testnet stand-in for USDT: 6 decimals like USDT on Polygon, anyone can mint.
///         Never deploy on a mainnet (TestnetGuard enforces it in the deploy script).
contract TestUSD is ERC20 {
    constructor() ERC20("Loply Test USD (worthless)", "tUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}
