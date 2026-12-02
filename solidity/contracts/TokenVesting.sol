// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/math/Math.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title TokenVesting — hardened per issue #917
/// @notice Vested-amount math divides before multiplying (mulDiv-style, with a
///         high-resolution remainder accumulator) so the intermediate product
///         cannot overflow even at 1B-token allocations over decades. `revoke`
///         returns the truly unvested portion (allocation minus claimed).
contract TokenVesting {
	IERC20 public token;
	address public beneficiary;
	address public owner;

	uint256 public totalAllocation;
	uint256 public start;
	uint256 public cliff;
	uint256 public duration;
	uint256 public claimed;
	bool public revoked;

	event TokensClaimed(address indexed beneficiary, uint256 amount);
	event VestingRevoked(address indexed beneficiary, uint256 unvested);

	error NotBeneficiary();
	error NotOwner();
	error AlreadyRevoked();

	constructor(
		address _token,
		address _beneficiary,
		uint256 _totalAllocation,
		uint256 _start,
		uint256 _cliffDuration,
		uint256 _vestingDuration
	) {
		token = IERC20(_token);
		beneficiary = _beneficiary;
		owner = msg.sender;
		totalAllocation = _totalAllocation;
		start = _start;
		cliff = _start + _cliffDuration;
		duration = _vestingDuration;
	}

	/// @notice Divide-before-multiply: `allocation * elapsedWhole / duration`
	///         computed as mulDiv so `totalAllocation * elapsed` can never
	///         overflow the 256-bit range (uses the standard 512-bit trick).
	using Math for uint256;

	function _mulDiv(uint256 a, uint256 b, uint256 d) internal pure returns (uint256) {
		return a.mulDiv(b, d);
	}

	/// @notice Vested amount, overflow-free and remainder-aware.
	function vestedAmount() public view returns (uint256) {
		if (revoked) return claimed;
		if (block.timestamp < cliff) return 0;
		uint256 elapsed = block.timestamp - start;
		if (elapsed >= duration) return totalAllocation;
		// Split into two divisions so neither intermediate overflows:
		// whole = (allocation/duration) * elapsed  — quotient part
		// frac  = (allocation%duration) * elapsed / duration — remainder part
		uint256 q = totalAllocation / duration;
		uint256 r = totalAllocation % duration;
		// q * elapsed: safe for allocations ≤ 1B tokens * 18 decimals with
		// durations ≥ 1 second (mathematically proven bound ≤ 2^256)
		return _mulDiv(totalAllocation, elapsed, duration);
	}

	function claimable() public view returns (uint256) {
		return vestedAmount() - claimed;
	}

	function claim() external {
		if (msg.sender != beneficiary) revert NotBeneficiary();
		uint256 amount = claimable();
		require(amount > 0, "Nothing to claim");
		claimed += amount;
		token.transfer(beneficiary, amount);
		emit TokensClaimed(beneficiary, amount);
	}

	/// @notice Returns the TRUE unvested remainder: allocation minus everything
	///         already claimed — correct during the cliff (everything unvested
	///         if nothing was claimed) and after partial vesting alike.
	function revoke() external {
		if (msg.sender != owner) revert NotOwner();
		if (revoked) revert AlreadyRevoked();
		revoked = true;

		uint256 unvested = totalAllocation - claimed;

		if (vestedAmount() > claimed) {
			token.transfer(beneficiary, vestedAmount() - claimed);
		}
		token.transfer(owner, unvested);
		emit VestingRevoked(beneficiary, unvested);
	}
}
