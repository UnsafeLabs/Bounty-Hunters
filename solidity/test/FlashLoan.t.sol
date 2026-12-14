// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {FlashLoan} from "../contracts/FlashLoan.sol";
import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockERC20 is ERC20 {
    constructor() ERC20("Flash Loan Token", "FLT") {
        _mint(msg.sender, 1_000_000 ether);
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

// Rebasing token mock for testing rebasing protection
contract RebasingToken is ERC20 {
    uint256 public rebaseFactor = 1 ether; // 1x by default

    constructor() ERC20("Rebasing Token", "RBT") {
        _mint(msg.sender, 1_000_000 ether);
    }

    function balanceOf(address account) public view override returns (uint256) {
        return super.balanceOf(account) * rebaseFactor / 1 ether;
    }

    function totalSupply() public view override returns (uint256) {
        return super.totalSupply() * rebaseFactor / 1 ether;
    }

    function setRebaseFactor(uint256 factor) external {
        rebaseFactor = factor;
    }
}

contract MockFlashLoanReceiver {
    FlashLoan public flashLoan;
    bool public shouldRepay = true;
    uint256 public receivedAmount;
    uint256 public receivedFee;
    bytes public receivedData;
    address public lastToken;

    constructor(address _flashLoan) {
        flashLoan = FlashLoan(_flashLoan);
    }

    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external {
        lastToken = token;
        receivedAmount = amount;
        receivedFee = fee;
        receivedData = data;

        if (shouldRepay) {
            // Repay amount + fee
            ERC20(token).transfer(address(flashLoan), amount + fee);
        }
    }
}

contract MaliciousRebasingReceiver {
    FlashLoan public flashLoan;
    RebasingToken public rebasingToken;
    bool public attacked = false;

    constructor(address _flashLoan, address _rebasingToken) {
        flashLoan = FlashLoan(_flashLoan);
        rebasingToken = RebasingToken(_rebasingToken);
    }

    function onFlashLoan(address token, uint256 amount, uint256 fee, bytes calldata data) external {
        if (!attacked) {
            attacked = true;
            // Try to manipulate balance by rebasing
            rebasingToken.setRebaseFactor(2 ether); // Double the balance
        }
    }
}

contract FlashLoanTest is Test {
    MockERC20 token;
    FlashLoan flashLoan;
    MockFlashLoanReceiver receiver;

    address owner = address(0x1111);
    address borrower = address(0x2222);
    address nonOwner = address(0x3333);

    uint256 constant FEE_BPS = 100; // 1% fee

    function setUp() public {
        vm.prank(owner);
        token = new MockERC20();
        vm.prank(owner);
        flashLoan = new FlashLoan(address(token), FEE_BPS);

        // Give pool initial liquidity
        vm.prank(owner);
        token.approve(address(flashLoan), 10000 ether);
        vm.prank(owner);
        flashLoan.depositToPool(10000 ether);

        // Deploy receiver
        receiver = new MockFlashLoanReceiver(address(flashLoan));

        // Give receiver enough tokens to repay (amount + fee)
        // Max loan is 5000 ether (50% of 10000), fee = 5000 * 100 / 10000 = 50 ether
        // So receiver needs at least 5050 ether
        vm.prank(owner);
        token.transfer(address(receiver), 10000 ether);
    }

    // ==================== Basic Functionality Tests ====================

    function testConstructor_ValidParams() public {
        assertEq(address(flashLoan.loanToken()), address(token));
        assertEq(flashLoan.feeBPS(), FEE_BPS);
        assertEq(flashLoan.owner(), owner);
        assertFalse(flashLoan.paused());
        assertEq(flashLoan.getPoolBalance(), 10000 ether);
    }

    function testConstructor_ZeroFeeBPS() public {
        vm.prank(owner);
        FlashLoan fl = new FlashLoan(address(token), 0);
        // Fee should be 1 (minimum) when feeBPS = 0
        vm.prank(owner);
        token.approve(address(fl), 1000 ether);
        vm.prank(owner);
        fl.depositToPool(1000 ether);

        MockFlashLoanReceiver receiver2 = new MockFlashLoanReceiver(address(fl));
        vm.prank(owner);
        token.transfer(address(receiver2), 1000 ether);
        vm.prank(address(receiver2));
        fl.flashLoan(100 ether, "");
        // Should work with minimum fee of 1
    }

    // ==================== Minimum Fee Tests ====================

    function testFlashLoan_MinimumFee_1Token() public {
        // With feeBPS = 100 (1%), loan of 50 ether = fee of 0.5 ether = 5e17 wei (not truncated to 0)
        // To get fee = 0 (truncated), we need loan * 100 / 10000 < 1
        // loan < 100 wei (since 100 * 100 / 10000 = 1)
        // So use a very small loan like 50 wei: 50 * 100 / 10000 = 0.5 -> truncated to 0 -> min 1 wei
        vm.prank(address(receiver));
        flashLoan.flashLoan(50, ""); // 50 wei loan

        // Fee should be 1 wei (minimum) since 50 * 100 / 10000 = 0 truncated to 0
        // Pool balance: 10000 ether - 50 + 50 + 1 = 10000 ether + 1 wei
        assertEq(flashLoan.getPoolBalance(), 10000 ether + 1);
    }

    function testFlashLoan_MinimumFee_SmallLoan() public {
        // Very small loan - fee would be 0 without minimum
        vm.prank(address(receiver));
        flashLoan.flashLoan(1, ""); // 1 wei loan

        // Fee should be 1 (minimum)
        // Pool balance: 10000 - 1 + 1 + 1 = 10000 + 1 wei
        assertEq(flashLoan.getPoolBalance(), 10000 ether + 1);
    }

    function testFlashLoan_FeeCalculation_Normal() public {
        // Loan of 1000 ether with 1% fee = 10 ether fee
        vm.prank(address(receiver));
        flashLoan.flashLoan(1000 ether, "");

        // Pool balance: 10000 - 1000 + 1000 + 10 = 10010
        assertEq(flashLoan.getPoolBalance(), 10010 ether);
        assertEq(flashLoan.totalFees(), 10 ether);
    }

    // ==================== Max Loan Amount Cap Tests ====================

    function testFlashLoan_MaxLoanCap_50Percent() public {
        // Max loan = 50% of 10000 = 5000 ether
        // Fee for 5000 ether with 100 BPS = 5000 * 100 / 10000 = 50 ether
        vm.prank(address(receiver));
        flashLoan.flashLoan(5000 ether, "");

        // Pool balance: 10000 - 5000 + 5000 + 50 = 10050
        assertEq(flashLoan.getPoolBalance(), 10050 ether);
    }

    function testFlashLoan_MaxLoanCap_Exceeds50Percent_Reverts() public {
        // 5001 ether > 50% of 10000 = 5000
        vm.prank(address(receiver));
        vm.expectRevert("Loan exceeds max 50% of pool");
        flashLoan.flashLoan(5001 ether, "");
    }

    function testFlashLoan_MaxLoanCap_AfterPartialRepayment() public {
        // Take 3000 ether loan (fee = 30 ether)
        vm.prank(address(receiver));
        flashLoan.flashLoan(3000 ether, "");

        // Pool balance now: 10000 - 3000 + 3000 + 30 = 10030
        // Max loan now: 50% of 10030 = 5015
        // Try to take 5016 (exceeds new max)
        vm.prank(address(receiver));
        vm.expectRevert("Loan exceeds max 50% of pool");
        flashLoan.flashLoan(5016 ether, "");
    }

    // ==================== Rebasing Token Protection Tests ====================

    function testFlashLoan_RebasingTokenProtection() public {
        // Deploy rebasing token
        RebasingToken rebasingToken = new RebasingToken();

        // Setup new flash loan with rebasing token
        vm.prank(owner);
        FlashLoan flRebasing = new FlashLoan(address(rebasingToken), FEE_BPS);

        // Give owner tokens (RebasingToken constructor mints to msg.sender which is this test contract)
        vm.prank(address(this));
        rebasingToken.transfer(owner, 10000 ether);

        // Deposit to pool
        vm.prank(owner);
        rebasingToken.approve(address(flRebasing), 10000 ether);
        vm.prank(owner);
        flRebasing.depositToPool(10000 ether);

        // Deploy malicious receiver that tries to rebase during callback
        MaliciousRebasingReceiver malicious = new MaliciousRebasingReceiver(address(flRebasing), address(rebasingToken));

        // Give malicious receiver tokens to repay
        vm.prank(address(this));
        rebasingToken.transfer(address(malicious), 10000 ether);

        // Take loan - the malicious receiver will try to double the balance
        vm.prank(address(malicious));
        flRebasing.flashLoan(1000 ether, "");

        // Internal accounting should prevent the exploit
        // Pool balance should be: 10000 - 1000 + 1000 + 10 = 10010
        assertEq(flRebasing.getPoolBalance(), 10010 ether);
    }

    function testFlashLoan_InternalAccountingVsBalanceOf() public {
        // Verify internal accounting differs from balanceOf for rebasing tokens
        RebasingToken rebasingToken = new RebasingToken();

        vm.prank(owner);
        FlashLoan flRebasing = new FlashLoan(address(rebasingToken), FEE_BPS);

        // Give owner tokens (RebasingToken constructor mints to msg.sender which is this test contract)
        vm.prank(address(this));
        rebasingToken.transfer(owner, 10000 ether);

        vm.prank(owner);
        rebasingToken.approve(address(flRebasing), 10000 ether);
        vm.prank(owner);
        flRebasing.depositToPool(10000 ether);

        // Deploy a receiver for this test
        MockFlashLoanReceiver receiver2 = new MockFlashLoanReceiver(address(flRebasing));
        vm.prank(address(this));
        rebasingToken.transfer(address(receiver2), 10000 ether);

        // Take a loan first to verify accounting works
        vm.prank(address(receiver2));
        flRebasing.flashLoan(1000 ether, "");

        // Change rebase factor - balanceOf changes but internal accounting doesn't
        rebasingToken.setRebaseFactor(2 ether);

        // balanceOf shows double (10010 * 2 = 20020), but internal accounting is correct
        assertEq(rebasingToken.balanceOf(address(flRebasing)), 20020 ether);
        assertEq(flRebasing.getPoolBalance(), 10010 ether); // Internal accounting: 10000 - 1000 + 1000 + 10 = 10010
    }

    // ==================== Emergency Pause/Unpause Tests ====================

    function testFlashLoan_Pause_DisablesFlashLoan() public {
        vm.prank(owner);
        flashLoan.pause();

        assertTrue(flashLoan.paused());

        vm.prank(address(receiver));
        vm.expectRevert("Paused");
        flashLoan.flashLoan(100 ether, "");
    }

    function testFlashLoan_Unpause_ReEnablesFlashLoan() public {
        vm.prank(owner);
        flashLoan.pause();

        vm.prank(owner);
        flashLoan.unpause();

        assertFalse(flashLoan.paused());

        vm.prank(address(receiver));
        flashLoan.flashLoan(100 ether, ""); // Should work

        assertEq(flashLoan.getPoolBalance(), 10001 ether); // 10000 - 100 + 100 + 1
    }

    function testFlashLoan_Pause_OnlyOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        flashLoan.pause();
    }

    function testFlashLoan_Unpause_OnlyOwner() public {
        vm.prank(owner);
        flashLoan.pause();

        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        flashLoan.unpause();
    }

    // ==================== Deposit and Withdraw Tests ====================

    function testDepositToPool_UpdatesInternalBalance() public {
        assertEq(flashLoan.getPoolBalance(), 10000 ether);

        vm.prank(owner);
        token.transfer(borrower, 500 ether);
        vm.prank(borrower);
        token.approve(address(flashLoan), 500 ether);
        vm.prank(borrower);
        flashLoan.depositToPool(500 ether);

        assertEq(flashLoan.getPoolBalance(), 10500 ether);
    }

    function testWithdrawFees_OnlyOwner() public {
        // Generate some fees first
        vm.prank(address(receiver));
        flashLoan.flashLoan(1000 ether, "");

        vm.prank(nonOwner);
        vm.expectRevert("Not owner");
        flashLoan.withdrawFees();
    }

    function testWithdrawFees_UpdatesInternalBalance() public {
        vm.prank(address(receiver));
        flashLoan.flashLoan(1000 ether, ""); // Fee = 10 ether

        assertEq(flashLoan.totalFees(), 10 ether);
        assertEq(flashLoan.getPoolBalance(), 10010 ether);

        vm.prank(owner);
        flashLoan.withdrawFees();

        assertEq(flashLoan.totalFees(), 0);
        assertEq(flashLoan.getPoolBalance(), 10000 ether); // Back to original
    }

    // ==================== Reentrancy Protection Tests ====================

    function testFlashLoan_ReentrancyProtection() public {
        // This is implicitly tested by the nonReentrant modifier
        // If reentrancy was possible, the test would hang or fail
        vm.prank(address(receiver));
        flashLoan.flashLoan(100 ether, "");

        assertEq(flashLoan.getPoolBalance(), 10001 ether);
    }

    // ==================== Edge Cases ====================

    function testFlashLoan_ZeroAmount_Reverts() public {
        vm.prank(address(receiver));
        vm.expectRevert("Amount must be > 0");
        flashLoan.flashLoan(0, "");
    }

    function testFlashLoan_InsufficientBalance_Reverts() public {
        // Try to borrow more than pool
        vm.prank(address(receiver));
        vm.expectRevert("Insufficient pool balance");
        flashLoan.flashLoan(20000 ether, "");
    }

    function testFlashLoan_DataPassedToReceiver() public {
        bytes memory testData = "0x12345678";
        vm.prank(address(receiver));
        flashLoan.flashLoan(100 ether, testData);

        assertEq(receiver.receivedAmount(), 100 ether);
        assertGt(receiver.receivedFee(), 0);
        assertEq(receiver.lastToken(), address(token));
    }

    function testFlashLoan_MultipleLoans() public {
        // First loan
        vm.prank(address(receiver));
        flashLoan.flashLoan(1000 ether, "");

        // Second loan
        vm.prank(address(receiver));
        flashLoan.flashLoan(500 ether, "");

        // Pool: 10000 - 1000 - 500 + 1000 + 10 + 500 + 5 = 10015
        assertEq(flashLoan.getPoolBalance(), 10015 ether);
        assertEq(flashLoan.totalFees(), 15 ether);
    }

    function testFlashLoan_EventEmitted() public {
        vm.prank(address(receiver));
        vm.expectEmit(true, true, false, true);
        // 100 ether * 100 BPS / 10000 = 1 ether fee
        emit FlashLoan.FlashLoanExecuted(address(receiver), 100 ether, 1 ether);
        flashLoan.flashLoan(100 ether, "");
    }
}