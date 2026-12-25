// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// Ownership and pause state shared by every vault that runs behind a proxy.
abstract contract VaultBase {
    address public owner;
    bool public paused;

    /// Reserved slots: this contract can grow without moving the state of its children.
    uint256[48] private __gap;

    error NotAllowed();

    modifier whenNotPaused() {
        if (paused) revert NotAllowed();
        _;
    }

    function setPaused(bool paused_) external {
        if (msg.sender != owner) revert NotAllowed();
        paused = paused_;
    }
}
