const { expect } = require("chai");
const { ethers } = require("hardhat");

// Tests for issue #918 — LiquidityPool first-depositor hardening.
describe("LiquidityPool first-depositor protection (issue #918)", function () {
	let tokenA, tokenB, pool;
	let alice, bob, mallory;

	const WAD = ethers.parseEther("1");

	beforeEach(async function () {
		[, alice, bob, mallory] = await ethers.getSigners();

		const PairA = await ethers.getContractFactory("MockERC20Pair");
		tokenA = await PairA.deploy("Token A", "TKA");
		await tokenA.waitForDeployment();

		const PairB = await ethers.getContractFactory("MockERC20Pair");
		tokenB = await PairB.deploy("Token B", "TKB");
		await tokenB.waitForDeployment();

		const LiquidityPool = await ethers.getContractFactory("LiquidityPool", alice);
		pool = await LiquidityPool.deploy(await tokenA.getAddress(), await tokenB.getAddress());
		await pool.waitForDeployment();

		// mint inventory
		for (const to of [alice, bob, mallory]) {
			await tokenA.mint(to.address, ethers.parseEther("1000"));
			await tokenB.mint(to.address, ethers.parseEther("1000"));
			await tokenA.connect(to).approve(await pool.getAddress(), ethers.MaxUint256);
			await tokenB.connect(to).approve(await pool.getAddress(), ethers.MaxUint256);
		}
	});

	it("locks MINIMUM_LIQUIDITY at address(0) on the first deposit", async function () {
		await pool.connect(alice).addLiquidity(WAD, WAD);
		const deadShares = await pool.balanceOf(ethers.ZeroAddress);
		expect(deadShares).to.equal(1000n); // MINIMUM_LIQUIDITY
	});

	it("first depositor receives LP minus the locked minimum", async function () {
		await pool.connect(alice).addLiquidity(WAD, WAD);
		const aliceLP = await pool.balanceOf(alice.address);
		// sqrt(1e18 * 1e18) = 1e18; minus 1000 locked
		expect(aliceLP).to.equal(WAD - 1000n);
	});

	it("rejects a dust-only first deposit (manipulation vector)", async function () {
		// 1 wei * 1 wei < MINIMUM_LIQUIDITY^2 → must revert
		await expect(pool.connect(mallory).addLiquidity(1n, 1n)).to.be.revertedWith(
			"Insufficient first liquidity",
		);
	});

	it("subsequent deposits mint proportionally to reserves", async function () {
		await pool.connect(alice).addLiquidity(WAD, WAD);
		const supply1 = await pool.totalSupply();
		await pool.connect(bob).addLiquidity(WAD, WAD);
		const bobLP = await pool.balanceOf(bob.address);
		// equal-side deposit matches the first provider's ratio
		expect(bobLP).to.equal(supply1 / 2n);
	});

	it("removeLiquidity pays out from internal reserves — a direct donation does not change payouts", async function () {
		await pool.connect(alice).addLiquidity(WAD, WAD);
		await pool.connect(bob).addLiquidity(WAD, WAD);

		// DONATION attack: mallory sends tokens directly to the pool (no LP minted)
		await tokenA.connect(mallory).transfer(await pool.getAddress(), ethers.parseEther("50"));

		const bobBalBefore = await tokenA.balanceOf(bob.address);
		const [outA] = await pool.connect(bob).removeLiquidity.staticCall(await pool.balanceOf(bob.address));
		// payout must be based on the recorded reserve, not the inflated balance
		expect(outA).to.equal(WAD);
		await pool.connect(bob).removeLiquidity(await pool.balanceOf(bob.address));
		const bobBalAfter = await tokenA.balanceOf(bob.address);
		expect(bobBalAfter - bobBalBefore).to.equal(WAD);
	});

	it("sync() re-aligns internal reserves with real balances and emits Sync", async function () {
		await pool.connect(alice).addLiquidity(WAD, WAD);
		await tokenA.connect(mallory).transfer(await pool.getAddress(), WAD);
		// reserves stale → sync realigns
		await expect(pool.connect(alice).sync()).to.emit(pool, "Sync");
		expect(await pool.reserveA()).to.equal(await tokenA.balanceOf(await pool.getAddress()));
	});
});
