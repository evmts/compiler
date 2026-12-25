// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {VaultBase} from "./VaultBase.sol";

/// Version 2, first draft: compiles without a warning, corrupts the deposits of version 1.
contract RewardsVault is VaultBase {
    struct Position {
        uint128 shares;
        uint64 lockedUntil;
        uint64 depositedAt;
    }

    uint256 public totalShares;
    address public treasury;
    uint64 public rewardRate;
    mapping(address account => Position) public positions;
    uint16 public lockBonusBps;

    function initialize(address owner_, address treasury_, uint64 rewardRate_) external {
        if (owner != address(0)) revert NotAllowed();
        owner = owner_;
        treasury = treasury_;
        rewardRate = rewardRate_;
    }

    function deposit() external payable whenNotPaused {
        Position storage position = positions[msg.sender];
        position.shares += uint128(msg.value);
        position.depositedAt = uint64(block.timestamp);
        totalShares += msg.value;
    }

    function lock(uint64 until) external {
        positions[msg.sender].lockedUntil = until;
    }
}
