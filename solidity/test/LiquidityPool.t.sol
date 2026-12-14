// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {LiquidityPool} from "../contracts/LiquidityPool.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory _name, string memory _symbol, uint256 _supply) {
        name = _name;
        symbol = _symbol;
        totalSupply = _supply;
        balanceOf[msg.sender] = _supply;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "Insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(balanceOf[from] >= amount, "Insufficient balance");
        require(allowance[from][msg.sender] >= amount, "Insufficient allowance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        allowance[from][msg.sender] -= amount;
        return true;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }
}

contract LiquidityPoolTest is Test {
    LiquidityPool pool;
    MockERC20 tokenA;
    MockERC20 tokenB;
    address user1 = address(0x1111);
    address user2 = address(0x2222);
    address attacker = address(0x3333);

    function setUp() public {
        // Deploy mock tokens
        tokenA = new MockERC20("Token A", "TKA", 1000000 ether);
        tokenB = new MockERC20("Token B", "TKB", 1000000 ether);

        // Deploy pool
        pool = new LiquidityPool(address(tokenA), address(tokenB));

        // Give tokens to users
        tokenA.mint(user1, 10000 ether);
        tokenB.mint(user1, 10000 ether);
        tokenA.mint(user2, 20000 ether);
        tokenB.mint(user2, 20000 ether);
        tokenA.mint(attacker, 50000 ether);
        tokenB.mint(attacker, 50000 ether);

        // Approve pool to spend tokens
        vm.prank(user1);
        tokenA.approve(address(pool), type(uint256).max);
        vm.prank(user1);
        tokenB.approve(address(pool), type(uint256).max);
        vm.prank(user2);
        tokenA.approve(address(pool), type(uint256).max);
        vm.prank(user2);
        tokenB.approve(address(pool), type(uint256).max);
        vm.prank(attacker);
        tokenA.approve(address(pool), type(uint256).max);
        vm.prank(attacker);
        tokenB.approve(address(pool), type(uint256).max);
    }

    // ==================== First Deposit Lock Tests ====================

    function testFirstDeposit_LocksMinimumLiquidity() public {
        // First deposit: 1000 ether each
        vm.prank(user1);
        uint256 lpTokens = pool.addLiquidity(1000 ether, 1000 ether);

        // LP tokens minted = sqrt(1000e18 * 1000e18) - MINIMUM_LIQUIDITY
        // = 1000e18 - 1000 = 1000000000000000000000 - 1000
        uint256 expectedLp = 1000 ether - 1000;
        assertEq(lpTokens, expectedLp, "First depositor receives LP minus minimum lock");

        // MINIMUM_LIQUIDITY locked at address(0)
        assertEq(pool.balanceOf(address(0)), 1000, "MINIMUM_LIQUIDITY locked at address(0)");

        // Total supply includes locked tokens
        assertEq(pool.totalSupply(), 1000 ether, "Total supply includes locked minimum");

        // Reserves updated correctly
        assertEq(pool.reserveA(), 1000 ether);
        assertEq(pool.reserveB(), 1000 ether);
    }

    function testFirstDeposit_ExactMinimumLiquidityReverts() public {
        // Try to deposit exactly the amount that would result in MINIMUM_LIQUIDITY
        // sqrt(amount^2) = amount, so we need amount = MINIMUM_LIQUIDITY + 1
        // But if amount = MINIMUM_LIQUIDITY, then lpTokens = 1000, minus 1000 = 0
        vm.prank(user1);
        vm.expectRevert("Insufficient liquidity for minimum lock");
        pool.addLiquidity(1000, 1000);
    }

    function testFirstDeposit_TooSmallReverts() public {
        // Very small deposit should revert
        vm.prank(user1);
        vm.expectRevert("Insufficient liquidity for minimum lock");
        pool.addLiquidity(100, 100);
    }

    function testFirstDeposit_ReceivesLPTokensMinusLocked() public {
        vm.prank(user1);
        uint256 lpTokens = pool.addLiquidity(10000 ether, 10000 ether);

        uint256 expectedLp = 10000 ether - 1000;
        assertEq(lpTokens, expectedLp);
        assertEq(pool.balanceOf(user1), expectedLp);
    }

    // ==================== Subsequent Deposits Tests ====================

    function testSubsequentDeposit_ProportionalFormula() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether); // Gets 1000 ether - 1000 LP tokens

        // Second deposit: proportional
        // lpFromA = 1000 ether * 1000 ether / 1000 ether = 1000 ether
        // lpFromB = 1000 ether * 1000 ether / 1000 ether = 1000 ether
        // lpTokens = min(1000 ether, 1000 ether) = 1000 ether
        vm.prank(user2);
        uint256 lpTokens = pool.addLiquidity(1000 ether, 1000 ether);

        assertEq(lpTokens, 1000 ether, "Proportional LP tokens for equal deposit");
        assertEq(pool.reserveA(), 2000 ether);
        assertEq(pool.reserveB(), 2000 ether);
    }

    function testSubsequentDeposit_DifferentRatio() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // Second deposit with different ratio - gets min of the two proportions
        // Pool reserves: 1000 A, 1000 B
        // Deposit: 1000 A, 2000 B
        // lpFromA = 1000 * 1000e18 / 1000e18 = 1000 ether
        // lpFromB = 2000 * 1000e18 / 1000e18 = 2000 ether
        // min = 1000 ether
        vm.prank(user2);
        uint256 lpTokens = pool.addLiquidity(1000 ether, 2000 ether);

        assertEq(lpTokens, 1000 ether, "Gets minimum proportional amount");
        assertEq(pool.reserveA(), 2000 ether);
        assertEq(pool.reserveB(), 3000 ether);
    }

    // ==================== Remove Liquidity Tests ====================

    function testRemoveLiquidity_UsesInternalReserves() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // User1 has 1000e18 - 1000 LP tokens
        uint256 user1Lp = pool.balanceOf(user1);

        // Remove all liquidity
        vm.prank(user1);
        (uint256 amountA, uint256 amountB) = pool.removeLiquidity(user1Lp);

        // Should get proportional share based on internal reserves
        // amountA = user1Lp * reserveA / totalSupply
        // = (1000e18 - 1000) * 1000e18 / 1000e18 = 1000e18 - 1000
        uint256 expectedA = 1000 ether - 1000;
        uint256 expectedB = 1000 ether - 1000;

        assertEq(amountA, expectedA);
        assertEq(amountB, expectedB);
        // Reserves should have MINIMUM_LIQUIDITY worth left (1000 each) due to locked LP at address(0)
        assertEq(pool.reserveA(), 1000);
        assertEq(pool.reserveB(), 1000);
    }

    function testRemoveLiquidity_DirectTransferDoesNotAffectPricing() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // Attacker donates tokens directly to pool (bypassing addLiquidity)
        vm.prank(attacker);
        tokenA.transfer(address(pool), 10000 ether);
        vm.prank(attacker);
        tokenB.transfer(address(pool), 10000 ether);

        // balanceOf(pool) is now 11000 ether each, but internal reserves are still 1000 ether
        assertEq(tokenA.balanceOf(address(pool)), 11000 ether);
        assertEq(tokenB.balanceOf(address(pool)), 11000 ether);
        assertEq(pool.reserveA(), 1000 ether);
        assertEq(pool.reserveB(), 1000 ether);

        // User2 adds liquidity - should use internal reserves, not inflated balances
        vm.prank(user2);
        uint256 lpTokens = pool.addLiquidity(1000 ether, 1000 ether);

        // Should get proportional to internal reserves (1000 each), not actual balances (11000 each)
        // lpFromA = 1000 * totalSupply / reserveA = 1000 * 1000e18 / 1000e18 = 1000 ether
        assertEq(lpTokens, 1000 ether, "Direct transfers don't affect LP pricing");

        // Now remove liquidity - should use internal reserves
        vm.prank(user2);
        (uint256 amountA, uint256 amountB) = pool.removeLiquidity(lpTokens);

        // Gets based on internal reserves, not actual balances
        assertEq(amountA, 1000 ether);
        assertEq(amountB, 1000 ether);

        // Internal reserves updated
        assertEq(pool.reserveA(), 1000 ether);
        assertEq(pool.reserveB(), 1000 ether);
    }

    function testRemoveLiquidity_RevertsIfZero() public {
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        vm.prank(user1);
        vm.expectRevert("Must burn > 0");
        pool.removeLiquidity(0);
    }

    function testRemoveLiquidity_RevertsIfInsufficient() public {
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        vm.prank(user1);
        uint256 excessiveAmount = pool.balanceOf(user1) + 1;
        vm.expectRevert("Insufficient LP tokens");
        pool.removeLiquidity(excessiveAmount);
    }

    // ==================== Sync Function Tests ====================

    function testSync_UpdatesReservesToMatchBalances() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // Donate tokens directly to pool
        vm.prank(attacker);
        tokenA.transfer(address(pool), 5000 ether);
        vm.prank(attacker);
        tokenB.transfer(address(pool), 3000 ether);

        // Reserves still old values
        assertEq(pool.reserveA(), 1000 ether);
        assertEq(pool.reserveB(), 1000 ether);

        // Call sync
        vm.prank(attacker);
        pool.sync();

        // Reserves now match actual balances
        assertEq(pool.reserveA(), 6000 ether);
        assertEq(pool.reserveB(), 4000 ether);
    }

    function testSync_EmitsSyncEvent() public {
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        vm.prank(attacker);
        tokenA.transfer(address(pool), 1000 ether);

        vm.prank(attacker);
        vm.expectEmit(true, true, false, true);
        emit LiquidityPool.Sync(2000 ether, 1000 ether);
        pool.sync();
    }

    function testSync_AfterDonation_PriceNormalized() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // Donate heavily to one side
        vm.prank(attacker);
        tokenA.transfer(address(pool), 9000 ether);

        // Sync to update reserves
        vm.prank(attacker);
        pool.sync();

        // Now pool has 10000 A, 1000 B
        assertEq(pool.reserveA(), 10000 ether);
        assertEq(pool.reserveB(), 1000 ether);

        // Add liquidity proportional to new reserves
        vm.prank(user2);
        uint256 lpTokens = pool.addLiquidity(1000 ether, 100 ether);

        // lpFromA = 1000 * 1000e18 / 10000e18 = 100 ether
        // lpFromB = 100 * 1000e18 / 1000e18 = 100 ether
        assertEq(lpTokens, 100 ether, "Sync normalizes pricing after donation");
    }

    // ==================== Price Manipulation Attack Tests ====================

    function testPriceManipulation_FirstDepositorTinyThenDonate() public {
        // ATTACK: First depositor deposits tiny amount, then donates large amount
        // to manipulate LP token price

        // Step 1: Attacker deposits tiny amount (just above minimum)
        vm.prank(attacker);
        uint256 lpTokens = pool.addLiquidity(1001, 1001);
        // Gets 1 LP token (1001 - 1000 = 1)

        assertEq(lpTokens, 1, "Attacker gets 1 LP token");
        assertEq(pool.balanceOf(address(0)), 1000, "Min liquidity locked");
        assertEq(pool.totalSupply(), 1001, "Total supply = 1001");

        // Step 2: Attacker donates large amount directly to pool
        vm.prank(attacker);
        tokenA.transfer(address(pool), 10000 ether);
        vm.prank(attacker);
        tokenB.transfer(address(pool), 10000 ether);

        // Without sync, internal reserves still 1001 each
        assertEq(pool.reserveA(), 1001);
        assertEq(pool.reserveB(), 1001);

        // Step 3: Victim adds liquidity (should not be manipulated)
        vm.prank(user1);
        uint256 victimLp = pool.addLiquidity(1000 ether, 1000 ether);

        // Victim gets proportional to INTERNAL reserves (1001 each), not actual balances
        // lpFromA = 1000e18 * 1001 / 1001 = 1000 ether
        assertEq(victimLp, 1000 ether, "Victim not affected by donation attack");

        // Step 4: Attacker removes liquidity - gets based on internal reserves
        vm.prank(attacker);
        (uint256 amountA, uint256 amountB) = pool.removeLiquidity(1);

        // Gets 1/1001 of internal reserves = ~1 each
        assertEq(amountA, 1);
        assertEq(amountB, 1);

        // Attack fails - attacker only gets ~1 token back, not the donated 10000 ether
    }

    function testPriceManipulation_SyncPreventsFutureAttacks() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // Donate to pool - heavily skewed to one side
        vm.prank(attacker);
        tokenA.transfer(address(pool), 9000 ether);

        // Sync to normalize
        vm.prank(attacker);
        pool.sync();

        // Now reserves: 10000 A, 1000 B
        assertEq(pool.reserveA(), 10000 ether);
        assertEq(pool.reserveB(), 1000 ether);

        // Subsequent deposits use correct pricing - deposit proportional to reserves
        // 1000 A (10% of 10000) and 100 B (10% of 1000)
        vm.prank(user2);
        uint256 lpTokens = pool.addLiquidity(1000 ether, 100 ether);

        // Should get 100 ether LP tokens (10% of total supply 1000 ether)
        assertEq(lpTokens, 100 ether, "Sync enables correct pricing");
    }

    // ==================== Edge Cases ====================

    function testMultipleDepositsAndRemovals() public {
        // First deposit
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // Second deposit
        vm.prank(user2);
        pool.addLiquidity(1000 ether, 1000 ether);

        // User1 removes half - get balance without vm.prank (staticcall from test contract)
        uint256 user1Lp = pool.balanceOf(user1);
        vm.prank(user1);
        pool.removeLiquidity(user1Lp / 2);

        // User2 removes all
        uint256 user2Lp = pool.balanceOf(user2);
        vm.prank(user2);
        pool.removeLiquidity(user2Lp);

        // User1 removes rest
        uint256 remainingLp = pool.balanceOf(user1);
        vm.prank(user1);
        pool.removeLiquidity(remainingLp);

        // Pool should have MINIMUM_LIQUIDITY worth left (1000 each) due to locked LP at address(0)
        assertEq(pool.reserveA(), 1000);
        assertEq(pool.reserveB(), 1000);
    }

    function testZeroAddressLockPermanent() public {
        vm.prank(user1);
        pool.addLiquidity(1000 ether, 1000 ether);

        // MINIMUM_LIQUIDITY at address(0) can never be removed
        assertEq(pool.balanceOf(address(0)), 1000);

        // Even after all other liquidity removed
        uint256 user1Lp = pool.balanceOf(user1);
        vm.prank(user1);
        pool.removeLiquidity(user1Lp);

        assertEq(pool.balanceOf(address(0)), 1000, "Locked liquidity permanent");
        assertEq(pool.totalSupply(), 1000, "Total supply still includes locked");
    }

    function testConstants() public {
        assertEq(pool.MINIMUM_LIQUIDITY(), 1000);
        assertEq(address(pool.tokenA()), address(tokenA));
        assertEq(address(pool.tokenB()), address(tokenB));
    }
}