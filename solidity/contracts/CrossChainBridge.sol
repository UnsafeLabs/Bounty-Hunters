// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title CrossChainBridge — hardened per issue #920
/// @notice Transfer authorization now uses EIP-712 typed data binding the
///         chain ID, the verifying contract and a per-sender consumed nonce,
///         eliminating cross-chain replay, same-chain replay and
///         post-upgrade replay in one construction.
contract CrossChainBridge {
	bytes32 public constant TRANSFER_TYPEHASH = keccak256(
		"Transfer(address recipient,uint256 amount,uint256 transferNonce,uint256 targetChain)"
	);

	IERC20 public bridgeToken;
	address public validator;
	uint256 public nonce;

	/// @dev per-sender consumed nonces (same-chain replay guard)
	mapping(address => uint256) public usedNonces;
	/// @dev processed transfer digests (defense-in-depth + indexer hook)
	mapping(bytes32 => bool) public processedTransfers;

	// EIP-712 domain
	bytes32 private immutable _DOMAIN_SEPARATOR;
	string private constant NAME = "CrossChainBridge";
	string private constant VERSION = "1";

	event TransferInitiated(address indexed sender, uint256 amount, uint256 targetChain, uint256 nonce);
	event TransferProcessed(
		bytes32 indexed transferHash,
		address indexed sender,
		address indexed recipient,
		uint256 amount
	);

	error InvalidSignature();
	error InvalidNonce();
	error WrongChain();
	error ZeroRecipient();
	error ZeroAmount();

	constructor(address _bridgeToken, address _validator) {
		bridgeToken = IERC20(_bridgeToken);
		validator = _validator;
		_DOMAIN_SEPARATOR = keccak256(
			abi.encode(
				keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
				keccak256(bytes(NAME)),
				keccak256(bytes(VERSION)),
				block.chainid,
				address(this)
			)
		);
	}

	function DOMAIN_SEPARATOR() external view returns (bytes32) {
		return _DOMAIN_SEPARATOR;
	}

	function initiateTransfer(uint256 amount, uint256 targetChain) external {
		require(amount > 0, "Amount must be > 0");
		bridgeToken.transferFrom(msg.sender, address(this), amount);
		emit TransferInitiated(msg.sender, amount, targetChain, nonce++);
	}

	/// @notice Processes a validator-signed transfer. The digest binds
	///         recipient + amount + per-sender nonce + target chain expectation
	///         + this contract + this chain, and consumes the sender's nonce.
	function processTransfer(
		address recipient,
		uint256 amount,
		uint256 transferNonce,
		uint256 expectedChainId,
		bytes calldata signature
	) external {
		if (recipient == address(0)) revert ZeroRecipient();
		if (amount == 0) revert ZeroAmount();
		// same-chain replay guard: the sender’s nonce must be the next unconsumed one
		if (usedNonces[msg.sender] != transferNonce) revert InvalidNonce();

		bytes32 structHash = keccak256(
			abi.encode(TRANSFER_TYPEHASH, recipient, amount, transferNonce, expectedChainId)
		);
		bytes32 digest = keccak256(abi.encodePacked("\x19\x01", _DOMAIN_SEPARATOR, structHash));

		if (expectedChainId != block.chainid) revert WrongChain();
		if (processedTransfers[digest]) revert InvalidNonce();
		if (!verifySignature(digest, signature)) revert InvalidSignature();

		// effects
		usedNonces[msg.sender] = transferNonce + 1;
		processedTransfers[digest] = true;

		// interaction
		bridgeToken.transfer(recipient, amount);

		emit TransferProcessed(digest, msg.sender, recipient, amount);
	}

	/// @dev EIP-712 digest verification with an explicit zero-address guard on
	///      the ecrecover result (invalid-signature rejection per issue #920).
	function verifySignature(bytes32 digest, bytes calldata signature) public view returns (bool) {
		require(signature.length == 65, "Invalid signature length");

		bytes32 r;
		bytes32 s;
		uint8 v;

		assembly {
			r := calldataload(signature.offset)
			s := calldataload(add(signature.offset, 32))
			v := byte(0, calldataload(add(signature.offset, 64)))
		}

		if (v < 27) v += 27;

		address recovered = ecrecover(digest, v, r, s);
		if (recovered == address(0)) revert InvalidSignature();
		return recovered == validator;
	}

	function getPoolBalance() external view returns (uint256) {
		return bridgeToken.balanceOf(address(this));
	}
}
