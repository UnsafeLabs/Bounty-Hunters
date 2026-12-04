// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {MultiSigWallet} from "../contracts/MultiSigWallet.sol";
import {ReentrantTarget} from "./mocks/ReentrantTarget.sol";

contract MultiSigWalletTest is Test {
    MultiSigWallet wallet;
    ReentrantTarget target;

    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address mallory = address(0xCAFE);

    function setUp() public {
        address[] memory owners = new address[](2);
        owners[0] = alice;
        owners[1] = bob;
        wallet = new MultiSigWallet(owners, 2);
        target = new ReentrantTarget(address(wallet));
        vm.deal(address(wallet), 10 ether);
    }

    function testSubmitConfirmExecuteStillWorks() public {
        vm.prank(alice);
        uint256 txId = wallet.submitTransaction(address(target), 1 ether, "");

        vm.prank(alice);
        wallet.confirmTransaction(txId);
        vm.prank(bob);
        wallet.confirmTransaction(txId);
        assertEq(wallet.getConfirmationCount(txId), 2);
        assertEq(wallet.confirmedAt(txId, alice), block.number);

        vm.prank(bob);
        wallet.executeTransaction(txId);

        (, bool executed, , ) = wallet.transactions(txId);
        assertTrue(executed);
        assertEq(address(target).balance, 1 ether);
    }

    function testRevokeStillWorks() public {
        vm.prank(alice);
        uint256 txId = wallet.submitTransaction(address(target), 1 ether, "");
        vm.prank(alice);
        wallet.confirmTransaction(txId);
        vm.prank(bob);
        wallet.confirmTransaction(txId);
        vm.prank(bob);
        wallet.revokeConfirmation(txId);

        assertEq(wallet.getConfirmationCount(txId), 1);
        assertEq(wallet.confirmedAt(txId, bob), 0);
        vm.prank(alice);
        vm.expectRevert("Not enough confirmations");
        wallet.executeTransaction(txId);
    }

    function testZeroAddressIsRejected() public {
        vm.prank(alice);
        vm.expectRevert("Zero address");
        wallet.submitTransaction(address(0), 1 ether, "");
    }

    function testRevocationDuringCallbackCannotExecute() public {
        vm.prank(alice);
        uint256 txId = wallet.submitTransaction(
            address(target), 1 ether, abi.encodeWithSelector(ReentrantTarget.attack.selector, 0)
        );
        vm.prank(alice);
        wallet.confirmTransaction(txId);
        vm.prank(bob);
        wallet.confirmTransaction(txId);

        vm.prank(bob);
        wallet.executeTransaction(txId);

        // The callback ran, both of its attacks were refused, and the wallet
        // still has both confirmations and paid out exactly once.
        assertEq(target.attacks(), 1);
        assertEq(target.received(), 1 ether);
        assertEq(address(target).balance, 1 ether);
        assertEq(wallet.getConfirmationCount(txId), 2);
        (, bool executedAfter, , ) = wallet.transactions(txId);
        assertTrue(executedAfter);
    }

    function testBlockLevelCheckPreventsFrontRunningARevocation() public {
        vm.prank(alice);
        uint256 txId = wallet.submitTransaction(address(target), 1 ether, "");
        vm.prank(alice);
        wallet.confirmTransaction(txId);
        uint256 confirmedAtBlock = block.number;
        vm.roll(block.number + 1);
        vm.prank(bob);
        wallet.confirmTransaction(txId);

        assertTrue(wallet.isConfirmedAtBlock(txId, block.number));
        assertEq(wallet.confirmationCountAt(txId, confirmedAtBlock), 1);
        assertFalse(wallet.isConfirmedAtBlock(txId, block.number + 1));

        // A revocation mined in the very next block cannot rewrite history.
        vm.roll(block.number + 1);
        vm.prank(bob);
        wallet.revokeConfirmation(txId);

        assertFalse(wallet.isConfirmedAtBlock(txId, block.number));
        assertTrue(wallet.isConfirmedAtBlock(txId, block.number - 1));
        vm.prank(alice);
        vm.expectRevert("Not enough confirmations");
        wallet.executeTransaction(txId);
    }

    function testExecuteGasStaysUnderTheBudget() public {
        vm.prank(alice);
        uint256 txId = wallet.submitTransaction(address(0xBEEF), 1 ether, "");
        vm.prank(alice);
        wallet.confirmTransaction(txId);
        vm.prank(bob);
        wallet.confirmTransaction(txId);

        vm.prank(bob);
        uint256 before = gasleft();
        wallet.executeTransaction(txId);
        uint256 used = before - gasleft();

        assertLt(used, 100_000, "executeTransaction is too expensive");
        emit log_named_uint("executeTransaction gas", used);
        assertEq(address(0xBEEF).balance, 1 ether);
    }

    function testOnlyAnOwnerMayAct() public {
        vm.prank(alice);
        uint256 txId = wallet.submitTransaction(address(target), 1 ether, "");
        vm.prank(mallory);
        vm.expectRevert("Not owner");
        wallet.confirmTransaction(txId);
    }
}
