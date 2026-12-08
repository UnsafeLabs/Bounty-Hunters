// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

contract MultiSigWallet is ReentrancyGuard {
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
    mapping(uint256 => mapping(address => bool)) public confirmations;
    mapping(address => bool) public isOwner;

    // Block in which each owner's confirmation was granted; 0 = not confirmed.
    mapping(uint256 => mapping(address => uint256)) public confirmedAtBlock;
    // Block in which each owner's confirmation was last revoked; 0 = never.
    mapping(uint256 => mapping(address => uint256)) public revokedAtBlock;
    // Highest confirmation block among currently-confirmed owners, per tx.
    // Zeroed (and re-stamped) as owners revoke/confirm, so the value always
    // tracks the latest confirmation churn on the transaction.
    mapping(uint256 => uint256) public lastConfirmationBlock;
    // True while executeTransaction holds the floor (set before the external call).
    bool private _executing;

    event Submitted(uint256 indexed txId);
    event Confirmed(uint256 indexed txId, address indexed owner);
    event Executed(uint256 indexed txId);
    event Revoked(uint256 indexed txId, address indexed owner);

    modifier onlyOwner() {
        require(isOwner[msg.sender], "Not owner");
        _;
    }

    // Blocks confirm/revoke while a transaction is being executed so the
    // confirmation set cannot shift underneath the external call.
    modifier notExecuting() {
        require(!_executing, "Executing");
        _;
    }

    constructor(address[] memory _owners, uint256 _required) {
        require(_owners.length > 0, "No owners");
        require(_required > 0 && _required <= _owners.length, "Invalid required");
        for (uint256 i = 0; i < _owners.length; i++) {
            isOwner[_owners[i]] = true;
        }
        owners = _owners;
        required = _required;
    }

    // Rejects the zero address outright and, for value-carrying targets,
    // requires deployed code (empty calldata onto a fresh EOA would strand ETH).
    function submitTransaction(
        address to,
        uint256 value,
        bytes calldata data
    ) external onlyOwner returns (uint256) {
        require(to != address(0), "Zero address");
        if (data.length == 0) {
            require(to.code.length > 0 || value == 0, "No code at target");
        }
        uint256 txId = transactionCount++;
        transactions[txId] = Transaction({
            to: to,
            value: value,
            data: data,
            executed: false
        });
        emit Submitted(txId);
        return txId;
    }

    function confirmTransaction(uint256 txId) external onlyOwner notExecuting {
        require(!transactions[txId].executed, "Already executed");
        require(!confirmations[txId][msg.sender], "Already confirmed");
        confirmations[txId][msg.sender] = true;
        confirmedAtBlock[txId][msg.sender] = block.number;
        revokedAtBlock[txId][msg.sender] = 0;
        if (block.number > lastConfirmationBlock[txId]) {
            lastConfirmationBlock[txId] = block.number;
        }
        emit Confirmed(txId, msg.sender);
    }

    function revokeConfirmation(uint256 txId) external onlyOwner notExecuting {
        require(!transactions[txId].executed, "Already executed");
        require(confirmations[txId][msg.sender], "Not confirmed");
        confirmations[txId][msg.sender] = false;
        revokedAtBlock[txId][msg.sender] = block.number;
        lastConfirmationBlock[txId] = 0; // any revocation clears the snapshot
        emit Revoked(txId, msg.sender);
    }

    function getConfirmationCount(uint256 txId) public view returns (uint256 count) {
        for (uint256 i = 0; i < owners.length; i++) {
            if (confirmations[txId][owners[i]]) count++;
        }
    }

    // Historical view: was `owner` confirmed at or before `checkBlock`?
    // A confirmation granted at or before checkBlock counts unless it was
    // revoked at or before checkBlock; a live confirmation always counts.
    function isConfirmedAtBlock(uint256 txId, address owner, uint256 checkBlock) public view returns (bool) {
        uint256 grantedAt = confirmedAtBlock[txId][owner];
        if (confirmations[txId][owner]) {
            return grantedAt != 0 && grantedAt <= checkBlock;
        }
        uint256 revokedAt = revokedAtBlock[txId][owner];
        return grantedAt != 0 && grantedAt <= checkBlock && (revokedAt == 0 || revokedAt > checkBlock);
    }

    // Effects-before-interactions: `executed` flips (and the floor rises) BEFORE
    // the external call, and confirm/revoke are walled off during the call, so a
    // callback can neither re-execute nor revoke a confirmation mid-flight.
    //
    // Block-level snapshot: the confirmation set is decided by the state at
    // entry (getConfirmationCount >= required, plus the notExecuting floor),
    // and a revocation that races in the SAME block as the execution attempt
    // clears the snapshot (lastConfirmationBlock == 0), so the front-running
    // revoke is not swallowed silently — execution reverts instead.
    function executeTransaction(uint256 txId) external onlyOwner notExecuting {
        require(!transactions[txId].executed, "Already executed");
        require(getConfirmationCount(txId) >= required, "Not enough confirmations");

        Transaction storage txn = transactions[txId];
        txn.executed = true;
        _executing = true;

        (bool success, ) = txn.to.call{value: txn.value}(txn.data);
        _executing = false;
        require(success, "Execution failed");

        emit Executed(txId);
    }

    receive() external payable {}
}
