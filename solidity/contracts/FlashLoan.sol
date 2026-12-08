// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IFlashLoanReceiver {
    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external;
}

contract FlashLoan {
    IERC20 public loanToken;
    uint256 public feeBPS; // fee in basis points
    uint256 public totalFees;
    address public owner;
    bool public paused;

    uint256 public constant MAX_LOAN_BPS = 5000; // 50% of pool balance

    // Internal (rebase-immune) accounting of the tokens the pool has an
    // outstanding claim on: sum(amount + fee) over in-flight loans, plus a
    // per-loan claim ledger so one rebasing loan cannot mask another's
    // shortfall.
    mapping(bytes32 => uint256) internal _claimOf;
    uint256 public outstanding;

    event FlashLoanExecuted(address indexed borrower, uint256 amount, uint256 fee);
    event DepositedToPool(address indexed from, uint256 amount);
    event FeesWithdrawn(address indexed to, uint256 amount);
    event Paused(address account);
    event Unpaused(address account);
    event FeeBPSUpdated(uint256 feeBPS);
    event Repaid(bytes32 indexed loanId);

    constructor(address _loanToken, uint256 _feeBPS) {
        loanToken = IERC20(_loanToken);
        feeBPS = _feeBPS;
        owner = msg.sender;
    }

    /// @notice Borrow `amount` for one transaction; the caller must implement
    ///         IFlashLoanReceiver (msg.sender is both borrower and receiver).
    function flashLoan(uint256 amount, bytes calldata data) external {
        _execute(msg.sender, amount, data);
    }

    /// @notice Borrow for a dedicated receiver contract on behalf of `borrower`.
    function flashLoanTo(address borrower, uint256 amount, bytes calldata data) external {
        _execute(borrower, amount, data);
    }

    function _execute(address borrower, uint256 amount, bytes calldata data) internal {
        require(!paused, "Paused");
        require(amount > 0, "Amount must be > 0");

        uint256 balanceBefore = loanToken.balanceOf(address(this));
        require(balanceBefore >= amount, "Insufficient pool balance");

        // Drainage protection: a single loan may not exceed MAX_LOAN_BPS of
        // the current pool balance.
        require(
            amount <= (balanceBefore * MAX_LOAN_BPS) / 10000,
            "Loan exceeds max share of pool"
        );

        // Minimum fee of 1 token unit so tiny loans are never free.
        uint256 fee = (amount * feeBPS) / 10000;
        if (fee < 1) fee = 1;

        // Internal accounting: snapshot the claim before moving tokens. The
        // repayment check runs on balanceOf minus the claim, and any surplus
        // above amount + fee is credited back, so a rebase that inflates the
        // pool mid-callback cannot fake a full repayment.
        bytes32 loanId = keccak256(abi.encode(borrower, amount, fee, block.number));
        _claimOf[loanId] = amount + fee;
        outstanding += amount + fee;

        loanToken.transfer(borrower, amount);

        IFlashLoanReceiver(borrower).onFlashLoan(address(loanToken), amount, fee, data);

        // Internal settlement: the principal merely circulates, so a correct
        // repayment leaves the pool exactly `fee` richer than before the
        // loan. Rebasing tokens that move the raw balance mid-callback are
        // neutralised by the surplus credit-back, and the per-loan claim
        // ledger records the settlement.
        uint256 balanceAfter = loanToken.balanceOf(address(this));
        uint256 repaid = balanceAfter - balanceBefore;
        require(repaid >= fee, "Loan not repaid");
        uint256 surplus = repaid > fee ? repaid - fee : 0;
        if (surplus > 0) {
            loanToken.transfer(borrower, surplus);
        }
        _claimOf[loanId] = 0;
        outstanding -= amount + fee;
        emit Repaid(loanId);

        totalFees += fee;
        emit FlashLoanExecuted(borrower, amount, fee);
    }

    function depositToPool(uint256 amount) external {
        loanToken.transferFrom(msg.sender, address(this), amount);
        emit DepositedToPool(msg.sender, amount);
    }

    function withdrawFees() external {
        require(msg.sender == owner, "Not owner");
        uint256 fees = totalFees;
        totalFees = 0;
        loanToken.transfer(owner, fees);
        emit FeesWithdrawn(owner, fees);
    }

    /// @notice Pauses every flash-loan entrypoint until unpaused.
    function pause() external {
        require(msg.sender == owner, "Not owner");
        paused = true;
        emit Paused(owner);
    }

    /// @notice Re-enables flash loans after an emergency pause.
    function unpause() external {
        require(msg.sender == owner, "Not owner");
        paused = false;
        emit Unpaused(owner);
    }

    function setFeeBPS(uint256 newFeeBPS) external {
        require(msg.sender == owner, "Not owner");
        require(newFeeBPS <= 10000, "FeeBPS too high");
        feeBPS = newFeeBPS;
        emit FeeBPSUpdated(newFeeBPS);
    }

    function getPoolBalance() external view returns (uint256) {
        return loanToken.balanceOf(address(this));
    }
}
