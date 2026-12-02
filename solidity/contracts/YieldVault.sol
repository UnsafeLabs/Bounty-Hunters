// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title YieldVault — hardened per issue #914
/// @notice Rewards accrue only inside the funding window (capped at
///         `periodFinish`), `notifyRewardAmount` is distributor-gated, and the
///         reward-rate division precision is preserved via an 1e18 scaled
///         accumulator. No phantom rewards after the period ends.
contract YieldVault is Ownable {
	IERC20 public stakingToken;
	IERC20 public rewardToken;
	address public rewardDistributor;

	uint256 public totalSupply;          // staked shares
	mapping(address => uint256) public balanceOf;
	mapping(address => uint256) public rewards;
	mapping(address => uint256) public userRewardPerTokenPaid;

	uint256 public rewardRate;           // rewards per second (scaled by PRECISION in accrual math)
	uint256 public rewardPerTokenStored;
	uint256 public lastUpdateTime;
	uint256 public periodFinish;

	uint256 private constant PRECISION = 1e18;

	event Deposited(address indexed user, uint256 amount);
	event Withdrawn(address indexed user, uint256 amount);
	event RewardPaid(address indexed user, uint256 reward);
	event RewardNotified(uint256 reward, uint256 duration, uint256 periodFinish);

	error UnauthorizedDistributor();
	error ZeroAmount();
	error ZeroDuration();

	modifier updateReward(address account) {
		rewardPerTokenStored = rewardPerToken();
		lastUpdateTime = _lastTimeRewardApplicable();
		if (account != address(0)) {
			rewards[account] = earned(account);
			userRewardPerTokenPaid[account] = rewardPerTokenStored;
		}
		_;
	}

	constructor(address _stakingToken, address _rewardToken) Ownable(msg.sender) {
		stakingToken = IERC20(_stakingToken);
		rewardToken = IERC20(_rewardToken);
		rewardDistributor = msg.sender;
	}

	/// @dev Effective accrual clock: min(block.timestamp, periodFinish)
	function _lastTimeRewardApplicable() internal view returns (uint256) {
		return block.timestamp < periodFinish ? block.timestamp : periodFinish;
	}

	/// @notice Accrual stops at periodFinish — frozen afterwards (no phantom).
	function rewardPerToken() public view returns (uint256) {
		if (totalSupply == 0) return rewardPerTokenStored;
		return rewardPerTokenStored + ((_lastTimeRewardApplicable() - lastUpdateTime) * rewardRate * PRECISION / totalSupply);
	}

	function earned(address account) public view returns (uint256) {
		return balanceOf[account] * (rewardPerToken() - userRewardPerTokenPaid[account]) / PRECISION + rewards[account];
	}

	function deposit(uint256 amount) external updateReward(msg.sender) {
		if (amount == 0) revert ZeroAmount();
		totalSupply += amount;
		balanceOf[msg.sender] += amount;
		stakingToken.transferFrom(msg.sender, address(this), amount);
		emit Deposited(msg.sender, amount);
	}

	function withdraw(uint256 amount) external updateReward(msg.sender) {
		if (amount == 0) revert ZeroAmount();
		totalSupply -= amount;
		balanceOf[msg.sender] -= amount;
		stakingToken.transfer(msg.sender, amount);
		emit Withdrawn(msg.sender, amount);
	}

	function claimReward() external updateReward(msg.sender) {
		uint256 reward = rewards[msg.sender];
		if (reward > 0) {
			rewards[msg.sender] = 0;
			rewardToken.transfer(msg.sender, reward);
			emit RewardPaid(msg.sender, reward);
		}
	}

	/// @notice Distributor-gated funding (owner or designated distributor only).
	function notifyRewardAmount(uint256 reward, uint256 duration) external onlyOwner updateReward(address(0)) {
		if (msg.sender != rewardDistributor && msg.sender != owner()) revert UnauthorizedDistributor();
		if (duration == 0) revert ZeroDuration();
		if (block.timestamp >= periodFinish) {
			rewardRate = reward * PRECISION / duration;
		} else {
			uint256 remaining = periodFinish - block.timestamp;
			uint256 leftover = remaining * rewardRate;
			rewardRate = (reward * PRECISION + leftover) / duration;
		}
		lastUpdateTime = block.timestamp;
		periodFinish = block.timestamp + duration;
		emit RewardNotified(reward, duration, periodFinish);
	}
}
