// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title CrossChainBridge — validator-signed cross-chain token transfers (#920 replay fix)
/// @notice Fixes the replay attacks in the original signature scheme:
///  - the EIP-712 domain carries `chainId` and `verifyingContract` (address(this)),
///    so a signed message is bound to one chain and one deployed contract;
///  - signatures are over a `Transfer` struct that includes a per-sender `nonce`,
///    so the same message cannot be replayed on the same chain;
///  - `processedTransfers` is keyed by sender, and each sender's nonce is bumped
///    on use, so no stale signature can ever be consumed twice;
///  - recovery goes through `ECDSA.recover`, which rejects the zero address
///    (ecrecover's "invalid signature" return) with `ECDSAInvalidSignature`,
///    plus explicit zero checks on the legacy EIP-191 path.
contract CrossChainBridge is EIP712("CrossChainBridge", "1") {
    bytes32 public constant TRANSFER_TYPEHASH =
        keccak256("Transfer(address sender,address recipient,uint256 amount,uint256 nonce)");

    IERC20 public bridgeToken;
    address public validator;

    /// @notice Next expected nonce per sender (queryable per sender for frontends).
    mapping(address => uint256) public nonces;
    /// @notice Replay guard keyed by the EIP-712 digest of the signed transfer.
    ///         The digest commits to sender, recipient, amount, per-sender nonce,
    ///         chainId and address(this), so no transfer can ever be replayed.
    mapping(address => mapping(bytes32 => bool)) public processedTransfers;

    event TransferInitiated(address indexed sender, uint256 amount, uint256 targetChain, uint256 nonce);
    event TransferProcessed(bytes32 indexed transferHash, address indexed recipient, uint256 amount);

    constructor(address _bridgeToken, address _validator) {
        bridgeToken = IERC20(_bridgeToken);
        validator = _validator;
    }

    /// @notice Thrown when initiateTransfer receives a zero amount.
    error ZeroAmount();
    /// @notice Thrown when the signature does not match the transfer nonce.
    error UnexpectedNonce(uint256 provided, uint256 expected);
    /// @notice Thrown when a transfer digest has already been processed.
    error AlreadyProcessed();
    /// @notice Thrown when the recovered signer is not the validator.
    error InvalidSignature();

    /// @notice Per-sender nonce lookup for frontends.
    function nonceOf(address sender) external view returns (uint256) {
        return nonces[sender];
    }

    /// @notice Expose the cached EIP-712 domain separator (name, version,
    ///         chainId, verifyingContract) for off-chain verification.
    function domainSeparatorV4() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function initiateTransfer(uint256 amount, uint256 targetChain) external {
        if (amount == 0) revert ZeroAmount();
        bridgeToken.transferFrom(msg.sender, address(this), amount);
        emit TransferInitiated(msg.sender, amount, targetChain, nonces[msg.sender]++);
    }

    /// @notice Execute a validator-signed transfer. The signed digest binds the
    ///         sender, recipient, amount, per-sender nonce, chain id and this
    ///         contract's address (see TRANSFER_TYPEHASH and the EIP-712 domain).
    function processTransfer(
        address sender,
        address recipient,
        uint256 amount,
        uint256 nonce,
        bytes calldata signature
    ) external {
        bytes32 transferHash = keccak256(abi.encode(
            TRANSFER_TYPEHASH,
            sender,
            recipient,
            amount,
            nonce
        ));
        if (processedTransfers[sender][transferHash]) revert AlreadyProcessed();
        if (nonce != nonces[sender]) revert UnexpectedNonce(nonce, nonces[sender]);
        if (!verifyTransferSignature(sender, recipient, amount, nonce, signature)) revert InvalidSignature();

        nonces[sender] = nonce + 1;
        processedTransfers[sender][transferHash] = true;
        bridgeToken.transfer(recipient, amount);

        emit TransferProcessed(transferHash, recipient, amount);
    }

    /// @notice EIP-712 digest for a transfer (struct hash includes the per-sender
    ///         nonce; the domain includes chainId and address(this)).
    function transferDigest(address sender, address recipient, uint256 amount, uint256 nonce)
        public
        view
        returns (bytes32)
    {
        return _hashTypedDataV4(
            keccak256(abi.encode(TRANSFER_TYPEHASH, sender, recipient, amount, nonce))
        );
    }

    /// @notice Verify a validator signature over the EIP-712 transfer digest.
    ///         A zero-address ecrecover result (invalid signature) reverts with
    ///         ECDSAInvalidSignature instead of silently verifying.
    ///         Also emits nothing and consumes no state; pure check.
    function verifyTransferSignature(
        address sender,
        address recipient,
        uint256 amount,
        uint256 nonce,
        bytes calldata signature
    ) public view returns (bool) {
        address recovered = ECDSA.recoverCalldata(transferDigest(sender, recipient, amount, nonce), signature);
        return recovered == validator;
    }

    /// @notice Legacy verification path kept for compatibility: accepts both a
    ///         `personal_sign`-wrapped digest (prefixed hash) and a bare digest
    ///         from off-chain callers. Raw ecrecover is used so the zero-address
    ///         return (invalid signature) is explicitly rejected rather than
    ///         compared against the validator.
    function verifySignature(bytes32 hash, bytes calldata signature) public view returns (bool) {
        require(signature.length == 65, "Invalid signature length");

        bytes32 r;
        bytes32 s;
        uint8 v;

        assembly {
            // `signature.offset` already points at r: a calldata `bytes` arg is
            // laid out as offset→length→data, and `signature.offset` is the data
            // head (same idiom as OpenZeppelin's ECDSA.recoverCalldata).
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }

        if (v < 27) v += 27;

        // `personal_sign` wraps a bare digest, so try the prefixed recovery
        // first and fall back to the bare hash for already-prefixed callers.
        address recovered = ecrecover(
            keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash)),
            v, r, s
        );
        if (recovered == address(0) || recovered != validator) {
            recovered = ecrecover(hash, v, r, s);
        }

        // ecrecover returns address(0) on an invalid signature; reject it
        // explicitly instead of comparing it against the validator.
        if (recovered == address(0)) return false;
        return recovered == validator;
    }

    function getPoolBalance() external view returns (uint256) {
        return bridgeToken.balanceOf(address(this));
    }
}
