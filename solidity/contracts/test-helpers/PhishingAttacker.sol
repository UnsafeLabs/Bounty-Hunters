// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IGovernanceToken {
    function delegateVote(address to) external;
}

/// @dev Simulates a phishing contract: forwards delegateVote from its own context.
///      Under the OLD tx.origin code, this would hijack the VICTIM's delegation.
///      Under the FIXED msg.sender code, it only affects the attacker's own account.
contract PhishingAttacker {
    address public immutable token;

    constructor(address _token) {
        token = _token;
    }

    function phishDelegate(address to) external {
        IGovernanceToken(token).delegateVote(to);
    }

    receive() external payable {}
}
