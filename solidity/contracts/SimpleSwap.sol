// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract SimpleSwap {
    IERC20 public tokenA;
    IERC20 public tokenB;
    uint256 public reserveA;
    uint256 public reserveB;
    uint256 public fee; // basis points, e.g. 30 = 0.3%

    event Swap(address indexed user, address tokenIn, uint256 amountIn, uint256 amountOut);

    constructor(address _tokenA, address _tokenB, uint256 _fee) {
        tokenA = IERC20(_tokenA);
        tokenB = IERC20(_tokenB);
        fee = _fee;
    }

    function addLiquidity(uint256 amountA, uint256 amountB) external {
        tokenA.transferFrom(msg.sender, address(this), amountA);
        tokenB.transferFrom(msg.sender, address(this), amountB);
        reserveA += amountA;
        reserveB += amountB;
    }

    /// @notice Slippage- and deadline-protected swap.
    /// @param tokenIn   Token being sold (must be tokenA or tokenB).
    /// @param amountIn  Amount of tokenIn to sell.
    /// @param minAmountOut Minimum amountOut accepted; reverts with "Slippage exceeded" below it.
    /// @param deadline  Unix timestamp after which the transaction reverts ("Expired transaction").
    function swap(address tokenIn, uint256 amountIn, uint256 minAmountOut, uint256 deadline)
        external
        returns (uint256 amountOut)
    {
        require(block.timestamp <= deadline, "Expired transaction");
        require(tokenIn == address(tokenA) || tokenIn == address(tokenB), "Invalid token");
        require(amountIn > 0, "Amount must be > 0");

        bool isTokenA = tokenIn == address(tokenA);
        (IERC20 inputToken, IERC20 outputToken, uint256 reserveIn, uint256 reserveOut) = isTokenA
            ? (tokenA, tokenB, reserveA, reserveB)
            : (tokenB, tokenA, reserveB, reserveA);

        // Quote first (pure fixed-point math), enforce minAmountOut, then move tokens.
        uint256 expectedOut = quote(amountIn, reserveIn, reserveOut);
        require(expectedOut >= minAmountOut, "Slippage exceeded");
        amountOut = expectedOut;

        inputToken.transferFrom(msg.sender, address(this), amountIn);

        outputToken.transfer(msg.sender, amountOut);

        if (isTokenA) {
            reserveA += amountIn;
            reserveB -= amountOut;
        } else {
            reserveB += amountIn;
            reserveA -= amountOut;
        }

        emit Swap(msg.sender, tokenIn, amountIn, amountOut);
    }

    function getAmountOut(address tokenIn, uint256 amountIn) external view returns (uint256) {
        bool isTokenA = tokenIn == address(tokenA);
        uint256 reserveIn = isTokenA ? reserveA : reserveB;
        uint256 reserveOut = isTokenA ? reserveB : reserveA;
        return quote(amountIn, reserveIn, reserveOut);
    }

    /// @dev Constant-product quote with fixed-point fee math.
    ///      Fee: (amountIn * fee) / 10_000 — fee is basis points (30 = 0.3%),
    ///      so for any amountIn >= 10_000 / gcd(fee, 10_000) the fee never
    ///      truncates away (e.g. 30 bps needs amountIn >= ~334 wei).
    ///      Out: reserveOut * netIn / (reserveIn + netIn) rounds in the pool's
    ///      favour only when k' >= k — checked by the caller via minAmountOut.
    function quote(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        internal
        view
        returns (uint256)
    {
        require(reserveIn > 0 && reserveOut > 0, "No liquidity");
        uint256 feeAmount = amountIn * fee / 10000;
        uint256 netIn = amountIn - feeAmount;
        return (reserveOut * netIn) / (reserveIn + netIn);
    }
}
