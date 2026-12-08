// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./StakingVault.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// Malicious staker: its receive() re-enters the vault's withdraw/claimRewards
// while the outer call is still in flight. The nested leg reverts (guard /
// emptied state) and is swallowed, so the outer leg completes exactly once.
contract ReentrantAttacker {
    StakingVault public vault;
    IERC20 public token;
    uint8 public attackMode; // 0 = idle, 1 = re-enter withdraw, 2 = re-enter claimRewards
    bool public nestedOk;
    uint256 public attackAmount;

    constructor(StakingVault _vault, IERC20 _token) {
        vault = _vault;
        token = _token;
    }

    receive() external payable {
        if (attackMode == 0) return; // plain funding
        if (attackMode == 1) {
            (bool ok, ) = address(vault).call(
                abi.encodeWithSignature("withdraw(uint256)", attackAmount)
            );
            nestedOk = ok;
        } else {
            (bool ok, ) = address(vault).call(
                abi.encodeWithSignature("claimRewards()")
            );
            nestedOk = ok;
        }
    }

    function stakeSelf(uint256 amount) external {
        token.transferFrom(msg.sender, address(this), amount);
        token.approve(address(vault), amount);
        vault.stake(amount);
    }

    function attackWithdraw(uint256 amount) external {
        attackAmount = amount;
        attackMode = 1;
        vault.withdraw(amount);
        attackMode = 0;
    }

    function attackWithdrawRaw(uint256 amount) external {
        // Same as attackWithdraw but leaves nestedOk untouched when the nested
        // leg reverts — used to show the guard error surfaces.
        attackAmount = amount;
        attackMode = 1;
        vault.withdraw(amount);
        attackMode = 0;
    }

    function attackClaim() external {
        attackMode = 2;
        vault.claimRewards();
        attackMode = 0;
    }

    function sweepETH() external {
        payable(msg.sender).transfer(address(this).balance);
    }
}
