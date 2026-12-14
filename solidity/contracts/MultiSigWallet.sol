// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract MultiSigWallet {
    address[] public owners;
    uint256 public required;
    uint256 public transactionCount;

    uint256 private _executing;

    struct Transaction {
        address to;
        uint256 value;
        bytes data;
        bool executed;
    }

    mapping(uint256 => Transaction) public transactions;
    mapping(uint256 => mapping(address => bool)) public confirmations;
    mapping(uint256 => mapping(address => uint256)) public confirmedAtBlock;
    mapping(uint256 => mapping(address => uint256)) public revokedAtBlock;
    mapping(uint256 => uint256) public lastConfirmationBlock;
    mapping(address => bool) public isOwner;

    event Submitted(uint256 indexed txId);
    event Confirmed(uint256 indexed txId, address indexed owner);
    event Executed(uint256 indexed txId);
    event Revoked(uint256 indexed txId, address indexed owner);

    modifier onlyOwner() {
        require(isOwner[msg.sender], "Not owner");
        _;
    }

    modifier notExecuting() {
        require(_executing == 0, "Reentrancy: wallet executing");
        _;
    }

    constructor(address[] memory _owners, uint256 _required) {
        require(_owners.length > 0, "No owners");
        require(_required > 0 && _required <= _owners.length, "Invalid required");
        for (uint256 i = 0; i < _owners.length; i++) {
            address owner = _owners[i];
            require(owner != address(0), "Invalid owner");
            require(!isOwner[owner], "Duplicate owner");
            isOwner[owner] = true;
        }
        owners = _owners;
        required = _required;
    }

    function submitTransaction(address to, uint256 value, bytes calldata data) external onlyOwner returns (uint256) {
        require(to != address(0), "Invalid target address");
        if (data.length > 0) {
            require(to.code.length > 0, "Target has no code");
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
        require(txId < transactionCount, "Tx does not exist");
        require(!transactions[txId].executed, "Already executed");
        require(!confirmations[txId][msg.sender], "Already confirmed");
        confirmations[txId][msg.sender] = true;
        confirmedAtBlock[txId][msg.sender] = block.number;
        revokedAtBlock[txId][msg.sender] = 0;
        lastConfirmationBlock[txId] = block.number;
        emit Confirmed(txId, msg.sender);
    }

    function revokeConfirmation(uint256 txId) external onlyOwner notExecuting {
        require(txId < transactionCount, "Tx does not exist");
        require(!transactions[txId].executed, "Already executed");
        require(confirmations[txId][msg.sender], "Not confirmed");
        confirmations[txId][msg.sender] = false;
        revokedAtBlock[txId][msg.sender] = block.number;
        emit Revoked(txId, msg.sender);
    }

    function isConfirmedAtBlock(uint256 txId, address owner, uint256 blockNumber) public view returns (bool) {
        uint256 cBlock = confirmedAtBlock[txId][owner];
        if (cBlock == 0 || cBlock > blockNumber) {
            return false;
        }
        uint256 rBlock = revokedAtBlock[txId][owner];
        if (rBlock != 0 && rBlock <= blockNumber) {
            return false;
        }
        return true;
    }

    function getConfirmationCount(uint256 txId) public view returns (uint256 count) {
        for (uint256 i = 0; i < owners.length; i++) {
            if (confirmations[txId][owners[i]]) count++;
        }
    }

    function getConfirmationCountAtBlock(uint256 txId, uint256 blockNumber) public view returns (uint256 count) {
        for (uint256 i = 0; i < owners.length; i++) {
            if (isConfirmedAtBlock(txId, owners[i], blockNumber)) count++;
        }
    }

    function executeTransaction(uint256 txId) external onlyOwner notExecuting {
        require(txId < transactionCount, "Tx does not exist");
        Transaction storage txn = transactions[txId];
        require(!txn.executed, "Already executed");
        require(getConfirmationCount(txId) >= required, "Not enough confirmations");
        require(getConfirmationCountAtBlock(txId, block.number) >= required, "Confirmation revoked in block");

        _executing = 1;
        txn.executed = true;

        (bool success, ) = txn.to.call{value: txn.value}(txn.data);
        _executing = 0;
        require(success, "Execution failed");

        emit Executed(txId);
    }

    receive() external payable {}
}
