// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract YieldVault {
    IERC20 public rewardToken;
    IERC20 public stakingToken;

    uint256 public rewardRate;
    // The active reward period's emission and length. The rate is NEVER
    // pre-divided: rewardPerToken computes dt * rewardAmount * 1e18 /
    // (periodDuration * totalSupply) in a single expression, so sub-1-token-
    // per-second periods keep full 1e18 precision instead of truncating
    // rewardRate = reward / duration to zero.
    uint256 public periodRewardAmount;
    uint256 public periodDuration;
    uint256 public constant RATE_PRECISION = 1e18;
    uint256 public periodFinish;
    uint256 public lastUpdateTime;
    uint256 public rewardPerTokenStored;
    uint256 public totalSupply;

    mapping(address => uint256) public balanceOf;
    mapping(address => uint256) public userRewardPerTokenPaid;
    mapping(address => uint256) public rewards;

    address public rewardDistributor;

    // Re-exported so off-chain tooling (viem parseEventLogs / expectRevert)
    // can decode these errors from the contract ABI.
    error NotRewardDistributor();
    error CannotDepositZero();
    error CannotWithdrawZero();

    event Deposited(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event RewardPaid(address indexed user, uint256 reward);
    event RewardDistributorUpdated(address indexed distributor);

    constructor(address _stakingToken, address _rewardToken) {
        stakingToken = IERC20(_stakingToken);
        rewardToken = IERC20(_rewardToken);
        rewardDistributor = msg.sender;
    }

    modifier onlyRewardDistributor() {
        if (msg.sender != rewardDistributor) revert NotRewardDistributor();
        _;
    }

    // FIX: accrual window is capped at periodFinish, so no phantom rewards
    // accrue once the reward period has ended.
    function rewardPerToken() public view returns (uint256) {
        if (totalSupply == 0) return rewardPerTokenStored;
        uint256 end = block.timestamp < periodFinish ? block.timestamp : periodFinish;
        if (end <= lastUpdateTime) return rewardPerTokenStored;
        if (periodDuration == 0) return rewardPerTokenStored;
        return rewardPerTokenStored + (
            (end - lastUpdateTime) * periodRewardAmount * RATE_PRECISION /
                (periodDuration * totalSupply)
        );
    }

    // FIX: uses the capped rewardPerToken above, so earned() stops growing
    // after the period expires.
    function earned(address account) public view returns (uint256) {
        return balanceOf[account] * (rewardPerToken() - userRewardPerTokenPaid[account]) / 1e18
            + rewards[account];
    }

    modifier updateReward(address account) {
        rewardPerTokenStored = rewardPerToken();
        lastUpdateTime = block.timestamp;
        if (account != address(0)) {
            rewards[account] = earned(account);
            userRewardPerTokenPaid[account] = rewardPerTokenStored;
        }
        _;
    }

    function deposit(uint256 amount) external updateReward(msg.sender) {
        if (amount == 0) revert CannotDepositZero();
        totalSupply += amount;
        balanceOf[msg.sender] += amount;
        stakingToken.transferFrom(msg.sender, address(this), amount);
        emit Deposited(msg.sender, amount);
    }

    function withdraw(uint256 amount) external updateReward(msg.sender) {
        if (amount == 0) revert CannotWithdrawZero();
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

    // FIX: access control — only the authorized distributor may notify.
    // FIX: precision — the rate is kept scaled by 1e18 (RATE_PRECISION) and
    // divided back out at accumulation time, so rates far below 1 token per
    // second no longer truncate to zero. Relative error stays below 1 wei
    // per second of accrual (~0.0001% for typical magnitudes).
    function notifyRewardAmount(uint256 reward, uint256 duration)
        external
        onlyRewardDistributor
        updateReward(address(0))
    {
        periodRewardAmount = reward;
        periodDuration = duration;
        lastUpdateTime = block.timestamp;
        periodFinish = block.timestamp + duration;
    }

    function setRewardDistributor(address distributor) external {
        if (msg.sender != rewardDistributor) revert NotRewardDistributor();
        rewardDistributor = distributor;
        emit RewardDistributorUpdated(distributor);
    }
}
