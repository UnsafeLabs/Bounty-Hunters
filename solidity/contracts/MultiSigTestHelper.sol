// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./MultiSigWallet.sol";

// Test helper: receives ETH from executeTransaction and, inside the
// execution callback, re-enters the wallet to confirm / revoke.
contract CallbackHelper {
    MultiSigWallet public wallet;
    uint256 public txId;
    address public actor;
    uint256 public reentryCount;
    bool public nestedOk;

    constructor(MultiSigWallet _wallet) {
        wallet = _wallet;
    }

    receive() external payable {
        if (address(wallet) == address(0)) return; // plain funding
        reentryCount++;
        if (actor != address(0)) {
            if (reentryCount == 1) {
                // First callback turn: the other owner revokes (front-run attempt);
                // the outcome is recorded, not propagated.
                (bool ok, ) = address(wallet).call(
                    abi.encodeWithSignature("revokeConfirmation(uint256)", txId)
                );
                revokeOk = ok;
            } else {
                // Second callback turn: actor re-confirms.
                (bool ok, ) = address(wallet).call(
                    abi.encodeWithSignature("confirmTransaction(uint256)", txId)
                );
                reconfirmOk = ok;
            }
        }
    }

    bool public reconfirmOk;
    bool public revokeOk;

    function setActor(address a, uint256 id) external {
        actor = a;
        txId = id;
    }

    // Tries to execute a transaction *during* the wallet's execution callback
    // and records whether the nested call succeeded.
    function tryReExecute() external {
        (bool ok, ) = address(wallet).call(
            abi.encodeWithSignature("executeTransaction(uint256)", txId)
        );
        nestedOk = ok;
    }

    function sweep() external {
        payable(msg.sender).transfer(address(this).balance);
    }
}

// Minimal code target for the code-size check on submitTransaction.
contract CodeTarget {
    uint256 public value;

    receive() external payable {
        value += msg.value;
    }
}

// Codeless target for negative code-size check (plain ETH transfer test).
