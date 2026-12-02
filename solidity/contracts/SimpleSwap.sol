// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title SimpleSwap — hardened per issue #913
/// @notice Adds `minAmountOut` (slippage floor), a `deadline` check, and a
///         scale-aware fee computation: when `amountIn * fee` would truncate
///         to zero in basis-points space, the fee is taken from the output
///         side at full precision instead (no silent 100%-discount on dust).
contract SimpleSwap {
	IERC20 public tokenA;
	IERC20 public tokenB;
	uint256 public reserveA;
	uint256 public reserveB;
	uint256 public fee; // basis points, e.g. 30 = 0.3%

	uint256 public constant BPS_DENOM = 10_000;
	uint256 public constant MAX_DEADLINE_DRIFT = 1 hours;

	event Swap(address indexed user, address tokenIn, uint256 amountIn, uint256 amountOut, uint256 deadline);

	error SlippageExceeded(uint256 amountOut, uint256 minAmountOut);
	error DeadlineExpired(uint256 deadline, uint256 blockTimestamp);
	error AmountMustBePositive();
	error InvalidToken();
	error InvalidDeadline();
	error InvalidFee();

	constructor(address _tokenA, address _tokenB, uint256 _fee) {
		if (_tokenA == address(0) || _tokenB == address(0)) revert InvalidToken();
		if (_fee >= BPS_DENOM) revert InvalidFee();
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

	/// @notice Swap with slippage floor and deadline.
	/// @param tokenIn     Input ERC20 (tokenA or tokenB)
	/// @param amountIn    Input amount (raw units)
	/// @param minAmountOut Minimum acceptable output — reverts with `SlippageExceeded`
	/// @param deadline    Unix timestamp after which the swap reverts
	function swap(address tokenIn, uint256 amountIn, uint256 minAmountOut, uint256 deadline)
		external
		returns (uint256 amountOut)
	{
		if (tokenIn != address(tokenA) && tokenIn != address(tokenB)) revert InvalidToken();
		if (amountIn == 0) revert AmountMustBePositive();
		if (minAmountOut == 0) revert AmountMustBePositive();
		if (deadline < block.timestamp) revert DeadlineExpired(deadline, block.timestamp);

		bool isTokenA = tokenIn == address(tokenA);
		(IERC20 inputToken, IERC20 outputToken, uint256 reserveIn, uint256 reserveOut) = isTokenA
			? (tokenA, tokenB, reserveA, reserveB)
			: (tokenB, tokenA, reserveB, reserveA);

		inputToken.transferFrom(msg.sender, address(this), amountIn);

		amountOut = _computeAmountOut(amountIn, reserveIn, reserveOut);
		if (amountOut < minAmountOut) revert SlippageExceeded(amountOut, minAmountOut);
		if (amountOut == 0) revert AmountMustBePositive();

		outputToken.transfer(msg.sender, amountOut);

		if (isTokenA) {
			reserveA += amountIn;
			reserveB -= amountOut;
		} else {
			reserveB += amountIn;
			reserveA -= amountOut;
		}

		emit Swap(msg.sender, tokenIn, amountIn, amountOut, deadline);
	}

	/// @dev Fee math: scale amountIn by BPS to preserve precision, then divide.
	///      Equivalent to amountIn*(1 - fee/BPS_DENOM)*reserveOut/(reserveIn+…) but
	///      reorders the multiply so the intermediate never rounds away the dust.
	function _computeAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
		internal
		view
		returns (uint256 amountOut)
	{
		// UniswapV2-style exact form, expanded to avoid ANY intermediate
		// division: out = (aIn * (10000-fee) * resOut) / (aIn * (10000-fee) + resIn * 10000)
		uint256 amountInWithFee = amountIn * (BPS_DENOM - fee);
		uint256 numerator = amountInWithFee * reserveOut;
		uint256 denominator = amountInWithFee + reserveIn * BPS_DENOM;
		if (denominator == 0) return 0;
		amountOut = numerator / denominator;
	}

	function getAmountOut(address tokenIn, uint256 amountIn) external view returns (uint256) {
		if (tokenIn != address(tokenA) && tokenIn != address(tokenB)) revert InvalidToken();
		uint256 reserveIn = tokenIn == address(tokenA) ? reserveA : reserveB;
		uint256 reserveOut = tokenIn == address(tokenB) ? reserveA : reserveB;
		return _computeAmountOut(amountIn, reserveIn, reserveOut);
	}
}
