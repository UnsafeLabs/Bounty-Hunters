// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IFlashLoanReceiver {
    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external;
}

contract FlashLoan is ReentrancyGuard {
    IERC20 public loanToken;
    uint256 public feeBPS; // fee in basis points
    uint256 public totalFees;
    address public owner;
    bool public paused;
    uint256 internal _poolBalance; // Internal accounting to prevent rebasing token exploits

    event FlashLoanExecuted(address indexed borrower, uint256 amount, uint256 fee);
    event PoolDeposit(address indexed depositor, uint256 amount);
    event FeesWithdrawn(address indexed owner, uint256 amount);
    event Paused(address indexed by);
    event Unpaused(address indexed by);

    constructor(address _loanToken, uint256 _feeBPS) {
        loanToken = IERC20(_loanToken);
        feeBPS = _feeBPS;
        owner = msg.sender;
        _poolBalance = 0;
    }

    // Minimum fee of 1 token prevents zero-fee flash loans
    // Max loan amount capped at 50% of pool balance prevents drainage
    // Internal accounting (_poolBalance) prevents rebasing token exploits
    // ReentrancyGuard prevents reentrancy attacks
    // Emergency pause/unpause for admin control
    function flashLoan(uint256 amount, bytes calldata data) external nonReentrant {
        require(!paused, "Paused");
        require(amount > 0, "Amount must be > 0");
        require(_poolBalance >= amount, "Insufficient pool balance");

        // Max loan amount: 50% of pool balance
        require(amount <= _poolBalance / 2, "Loan exceeds max 50% of pool");

        // Minimum fee of 1 token unit prevents free flash loans for small amounts
        uint256 fee = amount * feeBPS / 10000;
        if (fee == 0) fee = 1;

        _poolBalance -= amount;
        loanToken.transfer(msg.sender, amount);

        // Record balance before callback to verify repayment (rebasing-safe)
        uint256 balanceBefore = loanToken.balanceOf(address(this));
        IFlashLoanReceiver(msg.sender).onFlashLoan(address(loanToken), amount, fee, data);
        uint256 balanceAfter = loanToken.balanceOf(address(this));

        // Borrower directly transfers repayment (amount + fee)
        // Using transfer since msg.sender is the borrower/receiver
        loanToken.transfer(address(this), amount + fee);

        // Verify repayment: contract must have received back at least amount + fee
        uint256 balanceAfterRepayment = loanToken.balanceOf(address(this));
        require(balanceAfterRepayment >= balanceBefore + amount + fee, "Repayment failed");

        // Update internal accounting (tracks pool balance without relying on balanceOf)
        _poolBalance += amount + fee;

        totalFees += fee;
        emit FlashLoanExecuted(msg.sender, amount, fee);
    }

    function depositToPool(uint256 amount) external {
        require(amount > 0, "Amount must be > 0");
        loanToken.transferFrom(msg.sender, address(this), amount);
        _poolBalance += amount;
        emit PoolDeposit(msg.sender, amount);
    }

    function withdrawFees() external {
        require(msg.sender == owner, "Not owner");
        uint256 fees = totalFees;
        totalFees = 0;
        _poolBalance -= fees;
        loanToken.transfer(owner, fees);
        emit FeesWithdrawn(owner, fees);
    }

    /// @notice Emergency pause - disables all flash loan functions
    function pause() external {
        require(msg.sender == owner, "Not owner");
        paused = true;
        emit Paused(msg.sender);
    }

    /// @notice Emergency unpause - re-enables all flash loan functions
    function unpause() external {
        require(msg.sender == owner, "Not owner");
        paused = false;
        emit Unpaused(msg.sender);
    }

    function getPoolBalance() external view returns (uint256) {
        return _poolBalance;
    }
}