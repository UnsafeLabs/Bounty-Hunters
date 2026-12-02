const { expect } = require("chai");
const { ethers } = require("hardhat");

// Issue #917 — TokenVesting overflow + revoke correctness
describe("TokenVesting overflow & revoke (issue #917)", function () {
	let token, vesting;
	let owner, beneficiary;
	const YEAR = 365 * 24 * 3600;

	beforeEach(async function () {
		[owner, beneficiary] = await ethers.getSigners();
		const MockERC20Pair = await ethers.getContractFactory("MockERC20Pair");
		token = await MockERC20Pair.deploy("Vest", "VST");
		await token.waitForDeployment();
	});

	async function deploy(allocation, startOffset = 0, cliffDuration = 0, vestingDuration = YEAR) {
		const bn = await ethers.provider.getBlock("latest");
		const TokenVesting = await ethers.getContractFactory("TokenVesting", owner);
		const v = await TokenVesting.deploy(
			await token.getAddress(),
			beneficiary.address,
			allocation,
			bn.timestamp + startOffset,
			cliffDuration,
			vestingDuration,
		);
		await v.waitForDeployment();
		// fund contract so claim payouts can be honored
		await token.mint(await v.getAddress(), allocation);
		return v;
	}

	it("does not overflow at 1-billion-token allocation over 10 years", async function () {
		const BIG = ethers.parseEther(String(1_000_000_000)); // 1B tokens, 18 dec
		const v = await deploy(BIG, 0, 0, 10 * YEAR);
		// half-way
		await ethers.provider.send("evm_increaseTime", [5 * YEAR]);
		await ethers.provider.send("evm_mine");
		const vested = await v.vestedAmount();
		// must not throw, must be ~half of allocation
		const expectedHalf = BIG / 2n;
		const diff = vested > expectedHalf ? vested - expectedHalf : expectedHalf - vested;
		expect(diff).to.be.lte(expectedHalf / 1000n); // <0.1% drift
	});

	it("total claimed equals total allocation at vesting end (remainder handled)", async function () {
		const alloc = ethers.parseEther("7"); // awkward number exercising truncation
		const v = await deploy(alloc, 0, 0, YEAR);
		// claim progressively
		for (let quarter = 1; quarter <= 4; quarter++) {
			await ethers.provider.send("evm_increaseTime", [YEAR / 4]);
			await ethers.provider.send("evm_mine");
			const claimable = await v.claimable();
			if (claimable > 0n) {
				await v.connect(beneficiary).claim();
			}
		}
		// final: full claim possible, sum = allocation
		await ethers.provider.send("evm_increaseTime", [1]);
		await ethers.provider.send("evm_mine");
		const finalClaimable = await v.claimable();
		await v.connect(beneficiary).claim();
		const totalClaimed = await v.claimed();
		expect(totalClaimed).to.equal(alloc);
		expect(finalClaimable).to.equal(0);
	});

	it("revoke during the cliff returns the FULL unvested allocation (claimed is 0)", async function () {
		const alloc = ethers.parseEther("10");
		const v = await deploy(alloc, 0, 3600, YEAR); // 1h cliff
		// still in cliff → vested = 0, claimed = 0
		const ownerBalBefore = await token.balanceOf(owner.address);
		await v.revoke();
		const ownerBalAfter = await token.balanceOf(owner.address);
		expect(ownerBalAfter - ownerBalBefore).to.equal(alloc); // FULL allocation returned
	});

	it("revoke after partial vesting returns only truly unvested tokens", async function () {
		const alloc = ethers.parseEther("10");
		const v = await deploy(alloc, 0, 0, YEAR);
		// quarter elapsed → 1/4 vested
		await ethers.provider.send("evm_increaseTime", [YEAR / 4]);
		await ethers.provider.send("evm_mine");
		const vested = await v.vestedAmount();
		await v.connect(beneficiary).claim(); // claims vested portion
		const ownerBalBefore = await token.balanceOf(owner.address);
		await v.revoke();
		const ownerBalAfter = await token.balanceOf(owner.address);
		// owner gets only what beneficiary HASN'T claimed
		expect(ownerBalAfter - ownerBalBefore).to.equal(alloc - vested);
	});
});
