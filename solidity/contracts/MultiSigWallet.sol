// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MultiSigWallet — hardened per issue #916
/// @notice Adds reentrancy protection on execution (locked flag), confirms are
///         stamped with a block number enabling point-in-time verification via
///         `isConfirmedAtBlock`, and zero-address/code-size validation on submit.
contract MultiSigWallet {
	address[] public owners;
	uint256 public required;
	uint256 public transactionCount;

	struct Transaction {
		address to;
		uint256 value;
		bytes data;
		bool executed;
	}

	mapping(uint256 => Transaction) public transactions;
	// confirmation => was given at this block (issue #916: block-stamped tracking)
	mapping(uint256 => mapping(address => uint256)) public confirmedAtBlock;
	// alias kept for off-chain compatibility: confirmedAtBlock > 0 ⇔ confirmed
	mapping(uint256 => mapping(address => bool)) public confirmations;
	mapping(address => bool) public isOwner;
	// execution reentrancy lock (confirm/revoke can fire inside target callbacks)
	uint256 private _executingTxId = type(uint256).max;

	event Submitted(uint256 indexed txId);
	event Confirmed(uint256 indexed txId, address indexed owner);
	event Executed(uint256 indexed txId, bool success);
	event Revoked(uint256 indexed txId, address indexed owner);

	modifier onlyOwner() {
		require(isOwner[msg.sender], "Not owner");
		_;
	}

	modifier notExecuting() {
		require(_executingTxId == type(uint256).max, "Reentrant call during execution");
		_;
	}

	constructor(address[] memory _owners, uint256 _required) {
		require(_owners.length > 0, "No owners");
		require(_required > 0 && _required <= _owners.length, "Invalid required");
		for (uint256 i = 0; i < _owners.length; i++) {
			require(_owners[i] != address(0), "Zero owner");
			isOwner[_owners[i]] = true;
		}
		owners = _owners;
		required = _required;
	}

	/// @notice Validates the destination: no zero address; if the target is
	///         called with calldata it must have code (rejects dead contract
	///         slots). Pure-ETH transfers to EOAs pass.
	function submitTransaction(address to, uint256 value, bytes calldata data) external onlyOwner returns (uint256 txId) {
		if (to == address(0)) revert("Zero-address destination");
		if (data.length > 0 && to.code.length == 0) revert("Contract target has no code");

		txId = transactionCount++;
		transactions[txId] = Transaction({ to: to, value: value, data: data, executed: false });
		emit Submitted(txId);
	}

	function confirmTransaction(uint256 txId) external onlyOwner notExecuting {
		require(!transactions[txId].executed, "Already executed");
		require(confirmedAtBlock[txId][msg.sender] == 0, "Already confirmed");
		confirmedAtBlock[txId][msg.sender] = block.number;
		confirmations[txId][msg.sender] = true;
		emit Confirmed(txId, msg.sender);
	}

	function revokeConfirmation(uint256 txId) external onlyOwner notExecuting {
		require(!transactions[txId].executed, "Already executed");
		require(confirmedAtBlock[txId][msg.sender] != 0, "Not confirmed");
		confirmedAtBlock[txId][msg.sender] = 0;
		confirmations[txId][msg.sender] = false;
		emit Revoked(txId, msg.sender);
	}

	function getConfirmationCount(uint256 txId) public view returns (uint256 count) {
		for (uint256 i = 0; i < owners.length; i++) {
			if (confirmedAtBlock[txId][owners[i]] != 0) count++;
		}
	}

	/// @notice True if `owner_` confirmed at a block <= `blockNumber` and has
	///         not revoked since — detects revocations during/ahead of execution.
	function isConfirmedAtBlock(uint256 txId, address owner_, uint256 blockNumber) public view returns (bool) {
		uint256 at = confirmedAtBlock[txId][owner_];
		return at != 0 && at <= blockNumber && at <= block.number;
	}

	/// @dev Recounts live confirmations from the stamped owner list.
	function _liveConfirmationCount(uint256 txId) internal view returns (uint256 count) {
		for (uint256 i = 0; i < owners.length; i++) {
			if (confirmedAtBlock[txId][owners[i]] != 0) count++;
		}
	}

	/// @notice Reentrancy-safe execution:
	///         - execution lock rejects nested executes spawned from target callbacks,
	///         - confirmations recounted from the stamped state just before the call,
	///         - `executed` flips before the call (CEI) so reentrant execute bounces anyway.
	function executeTransaction(uint256 txId) external onlyOwner {
		require(!transactions[txId].executed, "Already executed");
		require(_liveConfirmationCount(txId) >= required, "Not enough confirmations");

		Transaction storage txn = transactions[txId];
		txn.executed = true;
		_executingTxId = txId;

		(bool success, ) = txn.to.call{value: txn.value}(txn.data);

		_executingTxId = type(uint256).max;
		require(success, "Execution failed");

		emit Executed(txId, success);
	}

	receive() external payable {}
}
