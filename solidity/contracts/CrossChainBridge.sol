// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// @title CrossChainBridge
/// @notice Transfers a token between chains on the authority of a validator
///         signature. Every payout is signed over an EIP-712 typed message that
///         binds the destination chain, this contract's address and a
///         per-recipient nonce.
contract CrossChainBridge is EIP712 {
    IERC20 public bridgeToken;
    address public validator;

    mapping(address => uint256) public nonces;
    mapping(bytes32 => bool) public processedTransfers;

    event TransferInitiated(address indexed sender, uint256 amount, uint256 targetChain, uint256 nonce);
    event TransferProcessed(bytes32 indexed transferHash, address indexed recipient, uint256 amount);

    /// @notice Domain separator: name="CrossChainBridge", version="1"
    ///         chainId and verifyingContract (this address) are added by EIP712
    constructor(address _bridgeToken, address _validator)
        EIP712("CrossChainBridge", "1")
    {
        bridgeToken = IERC20(_bridgeToken);
        validator = _validator;
    }

    /// @notice Initiate a transfer on the source chain.
    ///         Locks tokens in the bridge and emits an event for off-chain relay.
    function initiateTransfer(uint256 amount, uint256 targetChain) external {
        require(amount > 0, "Amount must be > 0");
        bridgeToken.transferFrom(msg.sender, address(this), amount);
        emit TransferInitiated(msg.sender, amount, targetChain, nonces[msg.sender]++);
    }

    /// @notice Process a transfer on the destination chain.
    ///         The validator signs an EIP-712 typed message containing:
    ///         - recipient, amount, nonce (per-recipient), chainId, verifyingContract
    ///         This prevents cross-chain replay, same-chain replay, and post-upgrade replay.
    function processTransfer(
        address recipient,
        uint256 amount,
        bytes calldata signature
    ) external {
        // Use per-recipient nonce for same-chain replay protection
        uint256 currentNonce = nonces[recipient];

        // Build the EIP-712 typed data hash
        // Domain separator includes: name, version, chainId, verifyingContract (address(this))
        // This binds the signature to this specific chain and contract deployment
        bytes32 structHash = keccak256(abi.encode(
            _TYPEHASH,
            recipient,
            amount,
            currentNonce
        ));

        bytes32 digest = _hashTypedDataV4(structHash);

        // Check if already processed (replay protection)
        require(!processedTransfers[digest], "Already processed");

        // Verify signature with zero-address check
        address signer = ECDSA.recover(digest, signature);
        require(signer != address(0), "Invalid signature: zero address recovered");
        require(signer == validator, "Invalid signature: not validator");

        // Increment nonce after successful verification to prevent reentrancy issues
        nonces[recipient] = currentNonce + 1;

        // Mark as processed
        processedTransfers[digest] = true;

        bridgeToken.transfer(recipient, amount);

        emit TransferProcessed(digest, recipient, amount);
    }

    /// @notice EIP-712 typehash for the Transfer struct
    bytes32 private constant _TYPEHASH = keccak256(
        "Transfer(address recipient,uint256 amount,uint256 nonce)"
    );

    /// @notice Returns the EIP-712 domain separator for testing/verification
    function getDomainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /// @notice Returns the EIP-712 typehash for the Transfer struct
    function getTypeHash() external pure returns (bytes32) {
        return _TYPEHASH;
    }

    function getPoolBalance() external view returns (uint256) {
        return bridgeToken.balanceOf(address(this));
    }
}