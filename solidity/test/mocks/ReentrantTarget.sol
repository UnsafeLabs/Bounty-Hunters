// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Tries to revoke a confirmation and re-enter execution from inside the
///      wallet's external call. Both attempts must fail.
contract ReentrantTarget {
    MultiSigLike private wallet;
    uint256 public attacks;
    uint256 public received;

    constructor(address _wallet) {
        wallet = MultiSigLike(_wallet);
    }

    function attack(uint256 txId) external payable {
        received += msg.value;
        // Revoking from the callback would drop the wallet below its threshold.
        (bool revoked, ) = address(wallet).call(
            abi.encodeWithSignature("revokeConfirmation(uint256)", txId)
        );
        // Re-entering execution would move the funds twice.
        (bool reentered, ) = address(wallet).call(
            abi.encodeWithSignature("executeTransaction(uint256)", txId)
        );
        require(!revoked && !reentered, "callback unexpectedly succeeded");
        attacks++;
    }

    receive() external payable {
        received += msg.value;
    }
}

interface MultiSigLike {
    function revokeConfirmation(uint256 txId) external;

    function executeTransaction(uint256 txId) external;
}
