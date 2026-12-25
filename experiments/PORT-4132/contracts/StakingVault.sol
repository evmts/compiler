// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

library ShareMath {
    function mulDown(uint256 a, uint256 b, uint256 d) internal pure returns (uint256) {
        require(d != 0, unicode"división por cero");
        return (a * b) / d;
    }

    function min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }
}

/// Accounting-only staking vault: deposits mint shares, rewards raise the share price.
contract StakingVault {
    using ShareMath for uint256;

    uint256 public constant BPS = 100 * 100;
    address public immutable owner;
    uint256 public immutable feeBps;
    uint256 public totalAssets;
    uint256 public totalShares;
    uint256 public feesAccrued;
    bool public paused;
    mapping(address => uint256) public shares;
    mapping(address => uint256) public unlockAt;
    mapping(address => mapping(address => uint256)) public allowance;

    event Deposit(address indexed who, uint256 assets, uint256 minted);
    event Withdraw(address indexed who, uint256 assets, uint256 burned);

    error Locked(uint256 until);
    error NotOwner();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(uint256 fee) {
        require(fee <= BPS / 10, "fee too high");
        owner = msg.sender;
        feeBps = fee;
    }

    function preview(uint256 assets) public view returns (uint256) {
        if (totalShares == 0) return assets;
        return assets.mulDown(totalShares, totalAssets);
    }

    function deposit(uint256 assets) external returns (uint256 minted) {
        require(!paused && assets > 0, "bad deposit");
        minted = preview(assets);
        require(minted != 0, "dust");
        totalAssets += assets;
        totalShares += minted;
        shares[msg.sender] += minted;
        unlockAt[msg.sender] = block.timestamp + 250;
        emit Deposit(msg.sender, assets, minted);
    }

    function approve(address spender, uint256 amount) external {
        allowance[msg.sender][spender] = amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        if (from != msg.sender) {
            uint256 left = allowance[from][msg.sender];
            require(left >= amount, "allowance");
            if (left != type(uint256).max) allowance[from][msg.sender] = left - amount;
        }
        require(shares[from] >= amount, "balance");
        unchecked {
            shares[from] -= amount;
            shares[to] += amount;
        }
    }

    function withdraw(uint256 burn) external returns (uint256 paid) {
        if (block.timestamp < unlockAt[msg.sender]) revert Locked(unlockAt[msg.sender]);
        burn = burn.min(shares[msg.sender]);
        uint256 gross = burn.mulDown(totalAssets, totalShares);
        uint256 fee = gross.mulDown(feeBps, BPS);
        paid = gross - fee;
        shares[msg.sender] -= burn;
        totalShares -= burn;
        totalAssets -= gross;
        feesAccrued += fee;
        emit Withdraw(msg.sender, paid, burn);
    }

    function reward(uint256 amount) external onlyOwner {
        totalAssets += amount;
    }

    function setPaused(bool value) external onlyOwner {
        paused = value;
    }

    /// Compound growth, bounded loop.
    function project(uint256 assets, uint256 rateBps, uint256 periods) external pure returns (uint256) {
        require(periods <= 32, "periods");
        for (uint256 i = 0; i < periods; i++) {
            assets += (assets * rateBps) / BPS;
        }
        return assets;
    }
}
