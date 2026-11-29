// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "../contracts/LiquidityPool.sol";

contract MockERC20 is ERC20 {
constructor(string memory name_, string memory symbol_) ERC20(name_, symbol_) {}
function mint(address to, uint256 amount) external { _mint(to, amount); }
}

interface Vm {
function prank(address sender) external;
function startPrank(address sender) external;
function stopPrank() external;
function expectRevert() external;
}

/// @notice Self-contained Foundry tests (no forge-std dependency).
contract LiquidityPoolTest {
Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);
address internal constant ATTACKER = address(0xA77AC);
address internal constant VICTIM = address(0xV1C71);

MockERC20 internal tokenA;
MockERC20 internal tokenB;
LiquidityPool internal pool;

function setUp() public {
    tokenA = new MockERC20("Token A", "TKA");
    tokenB = new MockERC20("Token B", "TKB");
    pool = new LiquidityPool(address(tokenA), address(tokenB));
    address[3] memory users = [address(this), ATTACKER, VICTIM];
    for (uint256 i = 0; i < users.length; i++) {
        tokenA.mint(users[i], 1_000_000);
        tokenB.mint(users[i], 1_000_000);
        vm.startPrank(users[i]);
        tokenA.approve(address(pool), type(uint256).max);
        tokenB.approve(address(pool), type(uint256).max);
        vm.stopPrank();
    }
    // setUp pranks above already approved for address(this) as users[0]
    tokenA.approve(address(pool), type(uint256).max);
    tokenB.approve(address(pool), type(uint256).max);
}

function _freshPool() internal returns (LiquidityPool p) {
    p = new LiquidityPool(address(tokenA), address(tokenB));
    tokenA.approve(address(p), type(uint256).max);
    tokenB.approve(address(p), type(uint256).max);
}

function testFirstDepositLocksMinimumLiquidity() public {
    uint256 lp = pool.addLiquidity(10_000, 10_000);
    require(lp == 9_000, "depositor gets liquidity minus lock");
    require(pool.balanceOf(address(this)) == 9_000, "depositor balance");
    require(pool.balanceOf(address(0)) == 1_000, "MINIMUM_LIQUIDITY locked at address(0)");
    require(pool.balanceOf(address(0)) == pool.MINIMUM_LIQUIDITY(), "lock equals constant");
    require(pool.totalSupply() == 10_000, "total supply includes lock");
    require(pool.reserveA() == 10_000 && pool.reserveB() == 10_000, "reserves");
}

function testFirstDepositTooSmallReverts() public {
    LiquidityPool p = _freshPool();
    vm.expectRevert();
    p.addLiquidity(1_000, 1_000); // sqrt == MINIMUM_LIQUIDITY, nothing left for depositor
}

function testSubsequentDepositsUseProportionalFormula() public {
    pool.addLiquidity(10_000, 10_000);
    uint256 lp = pool.addLiquidity(5_000, 5_000);
    require(lp == 5_000, "proportional LP for second deposit");
    require(pool.totalSupply() == 15_000, "supply after second deposit");
}

function testDonationAttackDoesNotAffectPricingOrRemoval() public {
    vm.prank(ATTACKER);
    uint256 attackerLp = pool.addLiquidity(10_000, 10_000);
    require(attackerLp == 9_000, "attacker first deposit");

    // Donation attack: direct transfers inflate balanceOf, not reserves.
    vm.startPrank(ATTACKER);
    tokenA.transfer(address(pool), 50_000);
    tokenB.transfer(address(pool), 50_000);
    vm.stopPrank();
    require(tokenA.balanceOf(address(pool)) == 60_000, "balance inflated");
    require(pool.reserveA() == 10_000, "reserve unaffected by donation");

    // Victim is priced off reserves / totalSupply, not inflated balances.
    vm.prank(VICTIM);
    uint256 victimLp = pool.addLiquidity(10_000, 10_000);
    require(victimLp == 10_000, "victim gets fair proportional LP, not diluted");

    // Attacker cannot redeem the donation via removeLiquidity.
    uint256 beforeA = tokenA.balanceOf(ATTACKER);
    vm.prank(ATTACKER);
    (uint256 outA, uint256 outB) = pool.removeLiquidity(attackerLp);
    require(outA == 4_500 && outB == 4_500, "redemption based on reserves only");
    require(tokenA.balanceOf(ATTACKER) == beforeA + 4_500, "no donation extracted");
}

function testPriceManipulationFirstDepositorCannotDrainVictim() public {
    // Classic attack: tiny first deposit + huge donation, then victim deposits.
    LiquidityPool p = _freshPool();
    // Even the tiny-first-deposit leg is now blocked if <= MINIMUM_LIQUIDITY,
    // and with a valid first deposit the donation leg has no pricing effect
    // (covered in testDonationAttackDoesNotAffectPricingOrRemoval).
    vm.expectRevert();
    p.addLiquidity(1, 1);
}

function testSyncRecoversReservesAfterDonation() public {
    pool.addLiquidity(10_000, 10_000);
    tokenA.transfer(address(pool), 50_000);
    tokenB.transfer(address(pool), 30_000);
    require(pool.reserveA() == 10_000, "pre-sync reserve");
    pool.sync();
    require(pool.reserveA() == 60_000, "sync updates reserveA to balance");
    require(pool.reserveB() == 40_000, "sync updates reserveB to balance");
}

function testRemoveLiquidityProportional() public {
    pool.addLiquidity(10_000, 10_000);
    (uint256 outA, uint256 outB) = pool.removeLiquidity(4_500);
    require(outA == 4_500 && outB == 4_500, "proportional removal");
    require(pool.reserveA() == 5_500 && pool.reserveB() == 5_500, "reserves reduced");
    require(pool.balanceOf(address(0)) == 1_000, "locked liquidity can never be removed");
}

}