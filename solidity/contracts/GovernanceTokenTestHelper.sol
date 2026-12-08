// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./GovernanceToken.sol";

// Phishing vector: an EOA calls the phishing contract; with the old tx.origin
// checks the contract could delegate the EOA's votes. With msg.sender checks
// the contract can only delegate ITS OWN (zero) balance.
contract PhishingRelay {
    // Re-exported so tests decoding relay reverts recognise the OZ error.
    error OwnableUnauthorizedAccount(address account);

    GovernanceToken public token;

    constructor(GovernanceToken _token) {
        token = _token;
    }

    // Tries to delegate on behalf of the EOA that called us (the classic
    // tx.origin phishing shape).
    function delegateForMe(address target) external {
        token.delegateVote(target);
    }

    // Tries the admin snapshot on behalf of the EOA owner.
    function snapshotForMe() external {
        token.snapshot();
    }
}
