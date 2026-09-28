// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.37;

/// @notice Test scripts run only on chains where coins are worthless. The deployer key of these
///         scripts may hold real funds on a mainnet, so the check is by chain id, not by intent.
library TestnetGuard {
    error NotATestnet(uint256 chainId);

    uint256 internal constant BSC_TESTNET = 97;
    uint256 internal constant POLYGON_AMOY = 80_002;
    uint256 internal constant ANVIL = 31_337;

    function check() internal view {
        uint256 id = block.chainid;
        if (id != BSC_TESTNET && id != POLYGON_AMOY && id != ANVIL) revert NotATestnet(id);
    }

    /// @dev Name used for `deployments/<name>.json` and in backend network ids.
    function networkName() internal view returns (string memory) {
        check();
        if (block.chainid == BSC_TESTNET) return "bsc-testnet";
        if (block.chainid == POLYGON_AMOY) return "polygon-amoy";
        return "anvil";
    }
}
