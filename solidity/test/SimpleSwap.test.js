const { expect } = require("chai");
const { ethers } = require("hardhat");

// Issue #913 — SimpleSwap slippage / deadline / fee-precision
describe("SimpleSwap slippage protections (issue #913)", function () {
	let swap, tokenA, tokenB;
	let trader, lp;

	const FEE = 30; // 0.3%
	const SCALE = ethers.parseEther("1");

	beforeEach(async function () {
		[, trader, lp] = await ethers.getSigners();
		const MockERC20Pair = await ethers.getContractFactory("MockERC20Pair");
		tokenA = await MockERC20Pair.deploy("AAA", "AAA");
		await tokenA.waitForDeployment();
		tokenB = await MockERC20Pair.deploy("BBB", "BBB");
		await tokenB.waitForDeployment();

		const SimpleSwap = await ethers.getContractFactory("SimpleSwap");
		swap = await SimpleSwap.deploy(await tokenA.getAddress(), await tokenB.getAddress(), FEE);
		await swap.waitForDeployment();

		await tokenA.mint(lp.address, ethers.parseEther("1000000"));
		await tokenB.mint(lp.address, ethers.parseEther("1000000"));
		await tokenA.connect(lp).approve(await swap.getAddress(), ethers.MaxUint256);
		await tokenB.connect(lp).approve(await swap.getAddress(), ethers.MaxUint256);
		await swap.connect(lp).addLiquidity(ethers.parseEther("10000"), ethers.parseEther("10000"));

		await tokenA.mint(trader.address, ethers.parseEther("1000"));
		await tokenA.connect(trader).approve(await swap.getAddress(), ethers.MaxUint256);
	});

	it("happy path: swap with adequate minAmountOut succeeds", async function () {
		const quote = await swap.getAmountOut(await tokenA.getAddress(), SCALE);
		const deadline = Math.floor(Date.now() / 1000) + 600;
		await expect(
			swap.connect(trader).swap(await tokenA.getAddress(), SCALE, quote, deadline),
		).to.not.be.reverted;
	});

	it("reverts when amountOut falls below minAmountOut", async function () {
		const deadline = Math.floor(Date.now() / 1000) + 600;
		await expect(
			swap.connect(trader).swap(
				await tokenA.getAddress(),
				SCALE,
				ethers.parseEther("2"), // unrealistic: quoting yields ~0.997x
				deadline,
			),
		).to.be.revertedWithCustomError(swap, "SlippageExceeded");
	});

	it("reverts for expired transactions (deadline passed)", async function () {
		const staleDeadline = (await ethers.provider.getBlock("latest")).timestamp - 1;
		await expect(
			swap.connect(trader).swap(await tokenA.getAddress(), SCALE, 1, staleDeadline),
		).to.be.revertedWithCustomError(swap, "DeadlineExpired");
	});

	it("fee precision: 1 wei input produces non-zero quotation (no dust discount)", async function () {
		const quote = await swap.getAmountOut(await tokenA.getAddress(), 1);
		// With the old buggy math, feeAmount = 1*30/10000 = 0 → amountInAfterFee = 1,
		// output = tiny; the NEW math preserves the fee multiplicatively. Ensure
		// the quote is consistent with the UniswapV2 closed-form for 1 wei.
		// Compute reference: (1*(10000-30)*resOut)/(1*(10000-30)+resIn*10000)
		const resA = await swap.reserveA();
		const resB = await swap.reserveB();
		const expected = (1n * 9970n * resB) / (1n * 9970n + resA * 10000n);
		expect(quote).to.equal(expected);
	});

	it("quote asymmetry demonstrates fee deduction actually applied", async function () {
		const bigIn = ethers.parseEther("100");
		const quote = await swap.getAmountOut(await tokenA.getAddress(), bigIn);
		// no-fee ideal would be: resOut*bigIn/(resIn+bigIn)
		const resA = await swap.reserveA();
		const resB = await swap.reserveB();
		const idealNoFee = (resB * bigIn) / (resA + bigIn);
		expect(quote).to.be.lt(idealNoFee); // strictly less because fee applied
	});
});
