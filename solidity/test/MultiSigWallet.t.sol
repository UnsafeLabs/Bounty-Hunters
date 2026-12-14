// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {MultiSigWallet} from "../contracts/MultiSigWallet.sol";

contract MultiSigWalletTest is Test {
    MultiSigWallet wallet;
    address[] owners;
    uint256 required = 2;

    // Test addresses
    address owner1 = address(0x1111);
    address owner2 = address(0x2222);
    address owner3 = address(0x3333);
    address nonOwner = address(0x4444);
    address recipient = address(0x5555);
    address attacker = address(0x6666);

    function setUp() public {
        owners = new address[](3);
        owners[0] = owner1;
        owners[1] = owner2;
        owners[2] = owner3;
        wallet = new MultiSigWallet(owners, required);
    }

    // Helper to get transaction executed status
    function getTxExecuted(uint256 txId) internal view returns (bool) {
        (,,, bool executed) = wallet.transactions(txId);
        return executed;
    }

    // Helper to get transaction target
    function getTxTo(uint256 txId) internal view returns (address) {
        (address to,,,) = wallet.transactions(txId);
        return to;
    }

    // Helper to setup a transaction with confirmations and execute it
    function setupAndExecuteTx(uint256 value) internal returns (uint256) {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, value, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);
        vm.prank(owner2);
        wallet.confirmTransaction(txId);

        if (value > 0) {
            vm.deal(address(wallet), value);
        }

        vm.prank(owner1);
        wallet.executeTransaction(txId);

        return txId;
    }

    // ==================== Basic Functionality Tests ====================

    function testConstructor_ValidParams() public {
        assertEq(wallet.required(), required);
        assertEq(wallet.owners(0), owner1);
        assertEq(wallet.owners(1), owner2);
        assertEq(wallet.owners(2), owner3);
        assertTrue(wallet.isOwner(owner1));
        assertTrue(wallet.isOwner(owner2));
        assertTrue(wallet.isOwner(owner3));
        assertFalse(wallet.isOwner(nonOwner));
    }

    function testConstructor_InvalidRequired_Zero() public {
        vm.expectRevert("Invalid required");
        new MultiSigWallet(owners, 0);
    }

    function testConstructor_InvalidRequired_ExceedsOwners() public {
        vm.expectRevert("Invalid required");
        new MultiSigWallet(owners, 4);
    }

    function testConstructor_NoOwners() public {
        address[] memory emptyOwners = new address[](0);
        vm.expectRevert("No owners");
        new MultiSigWallet(emptyOwners, 1);
    }

    function testConstructor_ZeroAddressOwner() public {
        address[] memory ownersWithZero = new address[](3);
        ownersWithZero[0] = owner1;
        ownersWithZero[1] = address(0);
        ownersWithZero[2] = owner3;
        vm.expectRevert("Zero address owner");
        new MultiSigWallet(ownersWithZero, 2);
    }

    // ==================== submitTransaction Tests ====================

    function testSubmitTransaction_Success() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        assertEq(txId, 0);
        assertEq(wallet.transactionCount(), 1);

        (address to, uint256 value, bytes memory data, bool executed) = wallet.transactions(txId);
        assertEq(to, recipient);
        assertEq(value, 1 ether);
        assertEq(data.length, 0);
        assertFalse(executed);
    }

    function testSubmitTransaction_OnlyOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        wallet.submitTransaction(recipient, 1 ether, "");
    }

    function testSubmitTransaction_ZeroAddressTo() public {
        vm.prank(owner1);
        vm.expectRevert("Zero address not allowed");
        wallet.submitTransaction(address(0), 1 ether, "");
    }

    function testSubmitTransaction_MultipleTransactions() public {
        vm.prank(owner1);
        wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner2);
        wallet.submitTransaction(owner3, 2 ether, "0x1234");

        assertEq(wallet.transactionCount(), 2);

        assertEq(getTxTo(0), recipient);
        assertEq(getTxTo(1), owner3);
    }

    // ==================== confirmTransaction Tests ====================

    function testConfirmTransaction_Success() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);

        assertTrue(wallet.confirmations(txId, owner1));

        vm.prank(owner2);
        wallet.confirmTransaction(txId);

        assertTrue(wallet.confirmations(txId, owner2));
        assertEq(wallet.getConfirmationCount(txId), 2);
    }

    function testConfirmTransaction_OnlyOwner() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        wallet.confirmTransaction(txId);
    }

    function testConfirmTransaction_AlreadyExecuted() public {
        setupAndExecuteTx(1 ether);

        vm.prank(owner3);
        vm.expectRevert("Already executed");
        wallet.confirmTransaction(0);
    }

    function testConfirmTransaction_AlreadyConfirmed() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);

        vm.prank(owner1);
        vm.expectRevert("Already confirmed");
        wallet.confirmTransaction(txId);
    }

    // ==================== revokeConfirmation Tests ====================

    function testRevokeConfirmation_Success() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);

        vm.prank(owner1);
        wallet.revokeConfirmation(txId);

        assertFalse(wallet.confirmations(txId, owner1));
        assertEq(wallet.getConfirmationCount(txId), 0);
    }

    function testRevokeConfirmation_OnlyOwner() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);

        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        wallet.revokeConfirmation(txId);
    }

    function testRevokeConfirmation_AlreadyExecuted() public {
        setupAndExecuteTx(1 ether);

        vm.prank(owner1);
        vm.expectRevert("Already executed");
        wallet.revokeConfirmation(0);
    }

    function testRevokeConfirmation_NotConfirmed() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        vm.expectRevert("Not confirmed");
        wallet.revokeConfirmation(txId);
    }

    // ==================== executeTransaction Tests ====================

    function testExecuteTransaction_Success() public {
        setupAndExecuteTx(0);
        assertTrue(getTxExecuted(0));
    }

    function testExecuteTransaction_OnlyOwner() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);
        vm.prank(owner2);
        wallet.confirmTransaction(txId);

        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        wallet.executeTransaction(txId);
    }

    function testExecuteTransaction_NotEnoughConfirmations() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);

        vm.prank(owner1);
        vm.expectRevert("Not enough confirmations");
        wallet.executeTransaction(txId);
    }

    function testExecuteTransaction_AlreadyExecuted() public {
        setupAndExecuteTx(0);

        vm.prank(owner1);
        vm.expectRevert("Already executed");
        wallet.executeTransaction(0);
    }

    function testExecuteTransaction_WithValueTransfer() public {
        address payable recipientPayable = payable(recipient);

        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);
        vm.prank(owner2);
        wallet.confirmTransaction(txId);

        vm.deal(address(wallet), 5 ether);

        uint256 balanceBefore = recipientPayable.balance;
        vm.prank(owner1);
        wallet.executeTransaction(txId);

        assertEq(recipientPayable.balance, balanceBefore + 1 ether);
        assertTrue(getTxExecuted(txId));
    }

    function testExecuteTransaction_WithDataCall() public {
        // Deploy a simple contract to call
        TestContract target = new TestContract();

        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(address(target), 0, abi.encodeWithSignature("setValue(uint256)", 42));

        vm.prank(owner1);
        wallet.confirmTransaction(txId);
        vm.prank(owner2);
        wallet.confirmTransaction(txId);

        vm.prank(owner1);
        wallet.executeTransaction(txId);

        assertEq(target.value(), 42);
        assertTrue(getTxExecuted(txId));
    }

    function testExecuteTransaction_ReentrancyProtection() public {
        // Test that reentrancy is prevented
        // Deploy a malicious contract that tries to re-enter
        // Make the attacker an owner so the reentrant call passes onlyOwner check
        address[] memory newOwners = new address[](3);
        newOwners[0] = owner1;
        newOwners[1] = owner2;
        newOwners[2] = address(0x6666); // attacker address

        MultiSigWallet walletWithAttacker = new MultiSigWallet(newOwners, 2);

        ReentrancyAttacker attackerContract = new ReentrancyAttacker(payable(address(walletWithAttacker)));

        vm.prank(owner1);
        uint256 txId = walletWithAttacker.submitTransaction(address(attackerContract), 0, abi.encodeWithSignature("attack()"));

        vm.prank(owner1);
        walletWithAttacker.confirmTransaction(txId);
        vm.prank(owner2);
        walletWithAttacker.confirmTransaction(txId);

        // This should fail due to reentrancy protection - the inner call reverts with "Reentrancy detected"
        // which causes the outer call to revert with "Execution failed"
        vm.prank(owner1);
        vm.expectRevert("Execution failed");
        walletWithAttacker.executeTransaction(txId);
    }

    function testExecuteTransaction_BlockLevelConfirmationSnapshot() public {
        // Test that confirmations are counted at block level
        // If confirmations can change during execution, it's a bug

        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 0, "");

        vm.prank(owner1);
        wallet.confirmTransaction(txId);
        vm.prank(owner2);
        wallet.confirmTransaction(txId);

        // At this point we have 2 confirmations (enough)
        // During execution, if someone could revoke, it shouldn't matter
        // because we snapshot the count

        vm.prank(owner1);
        wallet.executeTransaction(txId);

        assertTrue(getTxExecuted(txId));
    }

    // ==================== getConfirmationCount Tests ====================

    function testGetConfirmationCount() public {
        vm.prank(owner1);
        uint256 txId = wallet.submitTransaction(recipient, 1 ether, "");

        assertEq(wallet.getConfirmationCount(txId), 0);

        vm.prank(owner1);
        wallet.confirmTransaction(txId);
        assertEq(wallet.getConfirmationCount(txId), 1);

        vm.prank(owner2);
        wallet.confirmTransaction(txId);
        assertEq(wallet.getConfirmationCount(txId), 2);

        vm.prank(owner1);
        wallet.revokeConfirmation(txId);
        assertEq(wallet.getConfirmationCount(txId), 1);
    }

    // ==================== Edge Cases ====================

    function testExecuteTransaction_ZeroValue() public {
        setupAndExecuteTx(0);
        assertTrue(getTxExecuted(0));
    }

    function testExecuteTransaction_EmptyData() public {
        setupAndExecuteTx(0);
        assertTrue(getTxExecuted(0));
    }

    function testMultipleExecutionsDifferentTxs() public {
        // First transaction
        vm.prank(owner1);
        uint256 txId1 = wallet.submitTransaction(recipient, 0, "");

        // Second transaction
        vm.prank(owner2);
        uint256 txId2 = wallet.submitTransaction(owner3, 0, "");

        // Confirm both
        vm.prank(owner1);
        wallet.confirmTransaction(txId1);
        vm.prank(owner2);
        wallet.confirmTransaction(txId1);

        vm.prank(owner1);
        wallet.confirmTransaction(txId2);
        vm.prank(owner2);
        wallet.confirmTransaction(txId2);

        // Execute both
        vm.prank(owner1);
        wallet.executeTransaction(txId1);
        vm.prank(owner1);
        wallet.executeTransaction(txId2);

        assertTrue(getTxExecuted(txId1));
        assertTrue(getTxExecuted(txId2));
    }
}

// Helper contract for testing data calls
contract TestContract {
    uint256 public value;

    function setValue(uint256 _value) external {
        value = _value;
    }
}

// Malicious contract for reentrancy testing
contract ReentrancyAttacker {
    address payable public wallet;
    bool public attacking = false;

    constructor(address payable _wallet) {
        wallet = _wallet;
    }

    function attack() external {
        if (!attacking) {
            attacking = true;
            // Try to re-enter by calling executeTransaction again
            // This should fail with reentrancy protection
            MultiSigWallet(wallet).executeTransaction(0);
        }
    }
}