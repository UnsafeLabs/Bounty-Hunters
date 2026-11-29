// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./StakingVault.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Malicious contract used only in tests to attempt reentrancy.
/// @dev Its receive() tries a recursive withdraw / claimRewards call.
// With the fix this reverts: nonReentrant blocks the nested call
// and the balance / reward was already zeroed before the ETH send.
contract ReentrancyAttacker {
StakingVault public vault;
IERC20 public token;
uint256 public reenterAmount;
bool public doReenter;
bool public reenterClaimRewards;

constructor(address _vault, address _token) {
    vault = StakingVault(_vault);
    token = IERC20(_token);
}

function stake(uint256 amount) external {
    token.approve(address(vault), amount);
    vault.stake(amount);
}

function attackWithdraw(uint256 amount) external {
    reenterAmount = amount;
    reenterClaimRewards = false;
    doReenter = true;
    vault.withdraw(amount);
    doReenter = false;
}

function attackClaimRewards() external {
    reenterClaimRewards = true;
    doReenter = true;
    vault.claimRewards();
    doReenter = false;
}

receive() external payable {
    if (doReenter) {
        doReenter = false;
        if (reenterClaimRewards) {
            vault.claimRewards();
        } else {
            vault.withdraw(reenterAmount);
        }
    }
}

}