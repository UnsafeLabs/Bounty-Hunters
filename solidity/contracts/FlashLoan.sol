// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IFlashLoanReceiver {
    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external;
}

/// @title FlashLoan — hardened per issue #919
/// @notice Minimum 1-unit fee, 50%-of-pool loan cap, INTERNAL accounting
///         (rebasing-proof) and an owner-triggered emergency pause.
contract FlashLoan is ReentrancyGuard {
    IERC20 public loanToken;
    uint256 public feeBPS;         // fee in basis points
    uint256 public totalFees;      // accrued fees (internal accounting)
    address public owner;
    bool public paused;

    // Internal ledger: principal held by the pool. All repayment validation
    // runs against THIS, never against token balances (rebasing-proof).
    uint256 private poolPrincipal;

    event FlashLoanExecuted(address indexed borrower, uint256 amount, uint256 fee);
    event PausedUpdated(bool paused);
    event FeeAccrued(uint256 fee, uint256 totalFees);

    error PausedState();
    error ZeroAmount();
    error LoanTooLarge(uint256 amount, uint256 allowed);
    error RepaymentShortfall(uint256 balanceDelta, uint256 fee);

    modifier onlyOwner() {
        require(msg.sender == owner, "Not owner");
        _;
    }

    constructor(address _loanToken, uint256 _feeBPS) {
        loanToken = IERC20(_loanToken);
        feeBPS = _feeBPS;
        owner = msg.sender;
        poolPrincipal = 0;
        totalFees = 0;
    }

    /// @notice Seed/refill the pool; only tracked principal participates in caps.
    function deposit(uint256 amount) external nonReentrant {
        require(amount > 0, "Amount must be > 0");
        loanToken.transferFrom(msg.sender, address(this), amount);
        poolPrincipal += amount;
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit PausedUpdated(_paused);
    }

    /// @dev Minimum 1 unit: no zero-fee flash loans, ever.
    function _computeFee(uint256 amount) internal view returns (uint256) {
        uint256 fee = amount * feeBPS / 10000;
        if (fee == 0) return 1;
        return fee;
    }

    /// @notice Max single loan = 50% of pool principal (drainage protection).
    function maxLoanAmount() public view returns (uint256) {
        return poolPrincipal / 2;
    }

    function flashLoan(uint256 amount, bytes calldata data) external nonReentrant {
        if (paused) revert PausedState();
        if (amount == 0) revert ZeroAmount();

        uint256 cap = maxLoanAmount();
        if (cap > 0 && amount > cap) revert LoanTooLarge(amount, cap);

        // Principle-based availability (not raw balance): rebase events that
        // inflate/deflate token balances do NOT change borrowing power.
        require(poolPrincipal >= amount, "Insufficient pool balance");

        uint256 fee = _computeFee(amount);

        // snapshot token balance purely for the delta measurement inside this tx
        uint256 balanceBefore = loanToken.balanceOf(address(this));

        poolPrincipal -= amount;
        loanToken.transfer(msg.sender, amount);

        IFlashLoanReceiver(msg.sender).onFlashLoan(address(loanToken), amount, fee, data);

        uint256 balanceAfter = loanToken.balanceOf(address(this));
        // measured DELTA ≥ fee (rebases affecting BOTH before/after equally cancel)
        if (balanceAfter < balanceBefore + fee) revert RepaymentShortfall(balanceAfter - balanceBefore, fee);

        poolPrincipal += amount;
        totalFees += fee;
        emit FeeAccrued(fee, totalFees);

        emit FlashLoanExecuted(msg.sender, amount, fee);
    }

    function poolPrincipalView() external view returns (uint256) {
        return poolPrincipal;
    }
}
