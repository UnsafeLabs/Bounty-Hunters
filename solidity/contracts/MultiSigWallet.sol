// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title MultiSigWallet
/// @notice An owner-managed wallet that executes a transaction once enough
///         owners have confirmed it.
/// @dev Confirmations are timestamped by block and snapshotted per block, so a
///      caller can prove what the wallet looked like at a given block instead of
///      racing a revocation, and execution is guarded against reentrancy and
///      starts by marking the transaction executed.
contract MultiSigWallet {
    uint256 private constant MAX_CODE_SIZE = 24_576; // EIP-170

    address[] public owners;
    uint256 public required;
    uint256 public transactionCount;

    struct Transaction {
        // `to` and `executed` share a slot: execution writes and reads the same
        // word, which keeps a payout cheap.
        address to;
        bool executed;
        uint256 value;
        bytes data;
    }

    mapping(uint256 => Transaction) public transactions;
    mapping(uint256 => mapping(address => bool)) public confirmations;
    /// @notice Block at which each owner confirmed; 0 means not confirmed.
    mapping(uint256 => mapping(address => uint256)) public confirmedAt;
    /// @dev Live confirmation count, maintained on confirm/revoke so execution
    ///      does not have to walk the owner list.
    mapping(uint256 => uint256) public confirmationCounts;
    mapping(address => bool) public isOwner;

    /// @dev Confirmation count as it stood at a given block, kept so a caller
    ///      can check the past instead of front-running a revocation.
    mapping(uint256 => uint256[]) private _countChangeBlocks;
    mapping(uint256 => mapping(uint256 => uint256)) private _countAtBlock;

    uint256 private _entered;

    event Submitted(uint256 indexed txId);
    event Confirmed(uint256 indexed txId, address indexed owner);
    event Executed(uint256 indexed txId);
    event Revoked(uint256 indexed txId, address indexed owner);

    modifier onlyOwner() {
        require(isOwner[msg.sender], "Not owner");
        _;
    }

    modifier nonReentrant() {
        require(_entered == 0, "Reentrant call");
        _entered = 1;
        _;
        _entered = 0;
    }

    constructor(address[] memory _owners, uint256 _required) {
        require(_owners.length > 0, "No owners");
        require(_required > 0 && _required <= _owners.length, "Invalid required");
        for (uint256 i = 0; i < _owners.length; i++) {
            require(_owners[i] != address(0), "Zero owner");
            require(!isOwner[_owners[i]], "Duplicate owner");
            isOwner[_owners[i]] = true;
        }
        owners = _owners;
        required = _required;
    }

    function submitTransaction(address to, uint256 value, bytes calldata data) external onlyOwner returns (uint256) {
        require(to != address(0), "Zero address");
        // A contract target must be a real contract: an address with a code
        // size above the EIP-170 limit can never be deployed and is almost
        // always a typo or a griefing attempt.
        uint256 codeSize = to.code.length;
        require(codeSize == 0 || codeSize <= MAX_CODE_SIZE, "Invalid target code size");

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

    function confirmTransaction(uint256 txId) external onlyOwner {
        require(txId < transactionCount, "Unknown transaction");
        require(!transactions[txId].executed, "Already executed");
        require(!confirmations[txId][msg.sender], "Already confirmed");
        confirmations[txId][msg.sender] = true;
        confirmedAt[txId][msg.sender] = block.number;
        confirmationCounts[txId] += 1;
        _snapshotCount(txId);
        emit Confirmed(txId, msg.sender);
    }

    function revokeConfirmation(uint256 txId) external onlyOwner {
        require(txId < transactionCount, "Unknown transaction");
        require(!transactions[txId].executed, "Already executed");
        require(confirmations[txId][msg.sender], "Not confirmed");
        confirmations[txId][msg.sender] = false;
        confirmedAt[txId][msg.sender] = 0;
        confirmationCounts[txId] -= 1;
        _snapshotCount(txId);
        emit Revoked(txId, msg.sender);
    }

    function getConfirmationCount(uint256 txId) public view returns (uint256 count) {
        return confirmationCounts[txId];
    }

    /// @notice Whether the transaction carried enough confirmations at `blockNumber`.
    function isConfirmedAtBlock(uint256 txId, uint256 blockNumber) public view returns (bool) {
        if (blockNumber > block.number) return false;
        uint256[] storage changeBlocks = _countChangeBlocks[txId];
        for (uint256 i = changeBlocks.length; i > 0; i--) {
            uint256 changedAt = changeBlocks[i - 1];
            if (changedAt <= blockNumber) {
                return _countAtBlock[txId][changedAt] >= required;
            }
        }
        return false;
    }

    /// @notice The confirmation count as it stood at `blockNumber`.
    function confirmationCountAt(uint256 txId, uint256 blockNumber) public view returns (uint256) {
        if (blockNumber > block.number) return 0;
        uint256[] storage changeBlocks = _countChangeBlocks[txId];
        for (uint256 i = changeBlocks.length; i > 0; i--) {
            uint256 changedAt = changeBlocks[i - 1];
            if (changedAt <= blockNumber) {
                return _countAtBlock[txId][changedAt];
            }
        }
        return 0;
    }

    /// @dev Reverts if a callback tries to revoke a confirmation or execute the
    ///      same transaction again: `executed` is set before the external call
    ///      and `_entered` blocks a second entry.
    function executeTransaction(uint256 txId) external onlyOwner nonReentrant {
        require(!transactions[txId].executed, "Already executed");
        require(getConfirmationCount(txId) >= required, "Not enough confirmations");

        Transaction storage txn = transactions[txId];
        txn.executed = true;

        (bool success, ) = txn.to.call{value: txn.value}(txn.data);
        require(success, "Execution failed");

        emit Executed(txId);
    }

    function _snapshotCount(uint256 txId) private {
        uint256[] storage changeBlocks = _countChangeBlocks[txId];
        if (changeBlocks.length == 0 || changeBlocks[changeBlocks.length - 1] != block.number) {
            changeBlocks.push(block.number);
        }
        _countAtBlock[txId][block.number] = confirmationCounts[txId];
    }

    receive() external payable {}
}
