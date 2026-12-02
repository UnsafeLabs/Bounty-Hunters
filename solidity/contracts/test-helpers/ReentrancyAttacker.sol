// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IStakingVault {
	function stake(uint256 amount) external;
	function withdraw(uint256 amount) external;
	function claimRewards() external;
	function stakingToken() external view returns (address);
}

interface IMockERC20 {
	function approve(address spender, uint256 amount) external returns (bool);
	function balanceOf(address a) external view returns (uint256);
}

/// @dev Malicious contract used only by the test-suite for issue #911:
///      attempts reentrant calls into StakingVault.withdraw()/claimRewards().
contract ReentrancyAttacker {
	address public immutable vault;
	address public owner;

	constructor(address _vault) {
		vault = _vault;
		owner = msg.sender;
	}

	receive() external payable {
		// reentry attempt on every ETH payout from the vault
		IStakingVault(vault).withdraw(0);
	}

	function seedAndStake(uint256 amount) external {
		require(msg.sender == owner, "only owner");
		IMockERC20(IStakingVault(vault).stakingToken()).approve(vault, amount);
		IStakingVault(vault).stake(amount);
	}

	function attackWithdraw(uint256 amount) external {
		require(msg.sender == owner, "only owner");
		IStakingVault(vault).withdraw(amount);
	}

	function claimNormally() external {
		require(msg.sender == owner, "only owner");
		IStakingVault(vault).claimRewards();
	}
}
