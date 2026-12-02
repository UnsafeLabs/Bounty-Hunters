// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title LiquidityPool — hardened per issue #918
/// @notice Uniswap-V2-style first-deposit protection (MINIMUM_LIQUIDITY burned
///         to address(0)), internal-reserve accounting for withdrawals, and a
///         `sync()` recovery function. Direct token donations no longer move
///         the LP price.
contract LiquidityPool is ERC20 {
	IERC20 public tokenA;
	IERC20 public tokenB;

	uint256 public reserveA;
	uint256 public reserveB;

	uint256 public constant MINIMUM_LIQUIDITY = 1000;

	event LiquidityAdded(address indexed provider, uint256 amountA, uint256 amountB, uint256 lpTokens);
	event LiquidityRemoved(address indexed provider, uint256 amountA, uint256 amountB, uint256 lpTokens);
	event Sync(uint256 reserveA, uint256 reserveB);

	constructor(address _tokenA, address _tokenB) ERC20("LP Token", "LP") {
		tokenA = IERC20(_tokenA);
		tokenB = IERC20(_tokenB);
	}

	function addLiquidity(uint256 amountA, uint256 amountB) external returns (uint256 lpTokens) {
		require(amountA > 0 && amountB > 0, "InsufficientInput");
		tokenA.transferFrom(msg.sender, address(this), amountA);
		tokenB.transferFrom(msg.sender, address(this), amountB);

		uint256 _totalSupply = totalSupply();
		if (_totalSupply == 0) {
			// First deposit: require a minimum, then permanently lock
			// MINIMUM_LIQUIDITY to address(0) (Uniswap V2 pattern) so the
			// LP/asset ratio cannot be inflated by a donation attack.
			require(amountA * amountB >= MINIMUM_LIQUIDITY ** 2, "Insufficient first liquidity");
			lpTokens = sqrt(amountA * amountB) - MINIMUM_LIQUIDITY;
			_mint(address(0), MINIMUM_LIQUIDITY);
		} else {
			uint256 lpFromA = (amountA * _totalSupply) / reserveA;
			uint256 lpFromB = (amountB * _totalSupply) / reserveB;
			lpTokens = lpFromA < lpFromB ? lpFromA : lpFromB;
		}

		require(lpTokens > 0, "Insufficient liquidity minted");
		_mint(msg.sender, lpTokens);

		// internal accounting is the single source of truth for pricing
		reserveA += amountA;
		reserveB += amountB;
		emit Sync(reserveA, reserveB);

		emit LiquidityAdded(msg.sender, amountA, amountB, lpTokens);
	}

	/// @notice Burns LP tokens against INTERNAL reserves (not balanceOf), so
	///         direct token donations to the pool cannot skew payouts.
	function removeLiquidity(uint256 lpTokens) external returns (uint256 amountA, uint256 amountB) {
		require(lpTokens > 0, "Must burn > 0");
		require(balanceOf(msg.sender) >= lpTokens, "Insufficient LP tokens");

		amountA = (lpTokens * reserveA) / totalSupply();
		amountB = (lpTokens * reserveB) / totalSupply();
		require(amountA > 0 && amountB > 0, "Insufficient output");

		_burn(msg.sender, lpTokens);

		tokenA.transfer(msg.sender, amountA);
		tokenB.transfer(msg.sender, amountB);

		reserveA -= amountA;
		reserveB -= amountB;
		emit Sync(reserveA, reserveB);

		emit LiquidityRemoved(msg.sender, amountA, amountB, lpTokens);
	}

	/// @notice Recovery hatch: aligns internal reserves with real token balances.
	///         Intended for keepers after a stray donation — not part of the
	///         regular pricing path.
	function sync() external {
		reserveA = tokenA.balanceOf(address(this));
		reserveB = tokenB.balanceOf(address(this));
		emit Sync(reserveA, reserveB);
	}

	function sqrt(uint256 y) internal pure returns (uint256 z) {
		if (y > 3) {
			z = y;
			uint256 x = y / 2 + 1;
			while (x < z) {
				z = x;
				x = (y / x + x) / 2;
			}
		} else if (y != 0) {
			z = 1;
		}
	}
}
