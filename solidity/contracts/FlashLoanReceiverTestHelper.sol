// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./FlashLoan.sol";

/// @dev Minimal borrower: receives the loan, then repays amount + fee from
///      its own balance during the callback. `feeSource` pre-funds the fee.
contract FlashLoanReceiverTestHelper is IFlashLoanReceiver {
    IERC20 public immutable token;
    FlashLoan public immutable pool;

    uint256 public lastAmount;
    uint256 public lastFee;
    address public lastToken;

    constructor(address _token, address _pool) {
        token = IERC20(_token);
        pool = FlashLoan(_pool);
    }

    function onFlashLoan(address _token, uint256 amount, uint256 fee, bytes calldata) external override {
        lastToken = _token;
        lastAmount = amount;
        lastFee = fee;
        token.transfer(address(pool), amount + fee);
    }
}

/// @dev Underpays by one unit on purpose: the pool must revert.
contract BadReceiverTestHelper is IFlashLoanReceiver {
    IERC20 public immutable token;
    FlashLoan public immutable pool;
    uint256 public rebaseUpBy;

    constructor(address _token, address _pool) {
        token = IERC20(_token);
        pool = FlashLoan(_pool);
    }

    /// @dev Arms (or disarms) the mid-callback upward rebase.
    function setRebaseUpBy(uint256 delta) external {
        rebaseUpBy = delta;
    }

    function onFlashLoan(address _token, uint256 amount, uint256 fee, bytes calldata) external override {
        // Mid-callback upward rebase: inflates the pool's raw balance without
        // any transfer, so a balanceOf-only check would wrongly pass.
        if (rebaseUpBy > 0) {
            RebasingMockERC20(_token).rebaseUpPool(address(pool), rebaseUpBy);
        }
        token.transfer(address(pool), amount + fee - 1);
    }
}

/// @dev Rebasing mock: its balanceOf can move without any transfer, so the
///      pool cannot rely on balanceOf alone to validate repayment.
contract RebasingMockERC20 is IERC20 {
    string public name;
    string public symbol;
    uint8 public decimals = 18;
    uint256 public totalSupply;
    uint256 public upAdjustment;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory name_, string memory symbol_) {
        name = name_;
        symbol = symbol_;
    }

    /// @dev Mint `amount` units to `to`, tracking totalSupply.
    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// @dev Simulate a downward rebase: the pool's raw balance shrinks
    ///      without any transfer, like a rebasing token deflating mid-callback.
    function rebaseDownPool(address holder, uint256 delta) external {
        require(delta <= balanceOf[holder], "RebasingMock: holder too small");
        balanceOf[holder] -= delta;
        totalSupply -= delta;
        emit Transfer(holder, address(0), delta);
    }

    /// @dev Simulate an upward rebase: the holder's raw balance grows without
    ///      any transfer (balanceOf alone would pass even if unpaid).
    function rebaseUpPool(address holder, uint256 delta) external {
        balanceOf[holder] += delta;
        totalSupply += delta;
        emit Transfer(address(0), holder, delta);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "RebasingMock: insufficient allowance");
        if (allowed != type(uint256).max) {
            allowance[from][msg.sender] = allowed - amount;
        }
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }
}
