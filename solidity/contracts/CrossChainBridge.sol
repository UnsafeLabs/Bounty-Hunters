// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// @title CrossChainBridge
/// @notice Transfers a token between chains on the authority of a validator
///         signature. Every payout is signed over an EIP-712 typed message that
///         binds the destination chain, this contract's address and a
///         single-use nonce, so a signature can never be replayed — not on
///         another chain, not twice on this one, and not after an upgrade.
contract CrossChainBridge is EIP712 {
    /// @dev The signed payload. `chainId` and `nonce` sit in the struct as well
    ///      as in the EIP-712 domain, so the values the signer committed to are
    ///      visible in a wallet's typed-data prompt.
    bytes32 public constant TRANSFER_TYPEHASH = keccak256(
        "Transfer(address recipient,uint256 amount,uint256 chainId,uint256 transferNonce,uint256 nonce)"
    );

    IERC20 public bridgeToken;
    address public validator;

    /// @notice Outbound counter, kept for the UI.
    uint256 public nonce;

    /// @notice Next accepted nonce for each recipient. It is read on chain, so a
    ///         front-end always knows which value to sign: `nonces(recipient)`.
    mapping(address => uint256) public nonces;

    mapping(bytes32 => bool) public processedTransfers;

    event TransferInitiated(address indexed sender, uint256 amount, uint256 targetChain, uint256 nonce);
    event TransferProcessed(bytes32 indexed transferHash, address indexed recipient, uint256 amount);

    error InvalidSignature();
    error AlreadyProcessed();
    error SameChainTransfer();
    error ZeroAddress();

    constructor(address _bridgeToken, address _validator) EIP712("CrossChainBridge", "1") {
        if (_bridgeToken == address(0) || _validator == address(0)) revert ZeroAddress();
        bridgeToken = IERC20(_bridgeToken);
        validator = _validator;
    }

    function initiateTransfer(uint256 amount, uint256 targetChain) external {
        require(amount > 0, "Amount must be > 0");
        if (targetChain == block.chainid) revert SameChainTransfer();
        require(bridgeToken.transferFrom(msg.sender, address(this), amount), "transferFrom failed");
        emit TransferInitiated(msg.sender, amount, targetChain, nonce++);
    }

    /// @notice Release `amount` to `recipient` on this chain.
    /// @dev The digest covers the EIP-712 domain (name, version, chainId,
    ///      verifyingContract) plus the payload, so a signature produced for a
    ///      different chain or for an earlier deployment of this contract
    ///      recovers to a different address and is rejected.
    function processTransfer(
        address recipient,
        uint256 amount,
        uint256 transferNonce,
        bytes calldata signature
    ) external {
        if (recipient == address(0)) revert ZeroAddress();

        bytes32 transferHash = hashTransfer(recipient, amount, transferNonce);
        if (processedTransfers[transferHash]) revert AlreadyProcessed();

        address signer = _recover(transferHash, signature);
        if (signer == address(0) || signer != validator) revert InvalidSignature();

        // Effects before the external call: the nonce is consumed whether or
        // not the token transfer succeeds, so a signature is never usable
        // twice.
        processedTransfers[transferHash] = true;
        nonces[recipient] += 1;

        require(bridgeToken.transfer(recipient, amount), "transfer failed");

        emit TransferProcessed(transferHash, recipient, amount);
    }

    /// @notice The digest the validator signs for the next transfer to `recipient`.
    function hashTransfer(
        address recipient,
        uint256 amount,
        uint256 transferNonce
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    TRANSFER_TYPEHASH,
                    recipient,
                    amount,
                    block.chainid,
                    transferNonce,
                    nonces[recipient]
                )
            )
        );
    }

    /// @notice Check a payout signature without sending anything.
    function verifyTransfer(
        address recipient,
        uint256 amount,
        uint256 transferNonce,
        bytes calldata signature
    ) external view returns (bool) {
        address signer = _recover(hashTransfer(recipient, amount, transferNonce), signature);
        return signer != address(0) && signer == validator;
    }

    /// @notice Legacy helper for callers that hand over a bare hash signed with
    ///         `personal_sign`. A zero-address recovery means the signature was
    ///         malformed and is rejected here rather than compared.
    function verifySignature(bytes32 hash, bytes calldata signature) public view returns (bool) {
        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        address recovered = _recover(digest, signature);
        return recovered != address(0) && recovered == validator;
    }

    function getPoolBalance() external view returns (uint256) {
        return bridgeToken.balanceOf(address(this));
    }

    /// @dev Returns address(0) for a malformed signature. `tryRecover` also
    ///      rejects the malleable high-s form that a raw `ecrecover` accepts.
    function _recover(bytes32 digest, bytes calldata signature) internal pure returns (address) {
        if (signature.length != 65) return address(0);
        (address recovered, ECDSA.RecoverError error, ) = ECDSA.tryRecover(digest, signature);
        if (error != ECDSA.RecoverError.NoError) return address(0);
        return recovered;
    }
}
