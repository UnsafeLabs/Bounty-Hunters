// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IMultiSigExec {
	function executeTransaction(uint256 txId) external;
}

/// @dev Test fixture for issue #916: re-enters executeTransaction from receive().
contract CallbackBomb {
	address public wallet;
	address public owner;
	bool public armed;

	constructor(address _wallet) {
		wallet = _wallet;
		owner = msg.sender;
	}

	receive() external payable {
		if (!armed) {
			armed = true; // remember we entered from an execution
			IMultiSigExec(wallet).executeTransaction(0); // reentry attempt
		}
	}

	function arm() external {
		armed = true;
	}
}
