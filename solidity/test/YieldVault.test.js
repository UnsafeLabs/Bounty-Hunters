const { expect } = require("chai");
const { ethers } = require("hardhat");

// Issue #914 — phantom rewards, distributor access control, precision.
describe("YieldVault reward accounting (issue #914)", function () {
	let vault;
	let staking, reward;
	let owner, user, stranger;

	beforeEach(async function () {
		[owner, user, stranger] = await ethers.getSigners();
		const MockERC20Pair = await ethers.getContractFactory("MockERC20Pair");
		staking = await MockERC20Pair.deploy("Stake", "STK");
		await staking.waitForDeployment();
		reward = await MockERC20Pair.deploy("Reward", "RWD");
		await reward.waitForDeployment();

		const YieldVault = await ethers.getContractFactory("YieldVault", owner);
		vault = await YieldVault.deploy(await staking.getAddress(), await reward.getAddress());
		await vault.waitForDeployment();

		await staking.mint(user.address, ethers.parseEther("100"));
		await reward.mint(owner.address, ethers.parseEther("1000"));
		await staking.connect(user).approve(await vault.getAddress(), ethers.MaxUint256);
		await reward.connect(owner).approve(await vault.getAddress(), ethers.MaxUint256);
	});

	it("no phantom rewards after the period ends", async function () {
		await vault.connect(user).deposit(ethers.parseEther("10"));
		await vault.connect(owner).notifyRewardAmount(ethers.parseEther("100"), 86400); // 1 day
		// advance 2 days (double the funding period)
		await ethers.provider.send("evm_increaseTime", [2 * 86400]);
		await ethers.provider.send("evm_mine");
		const earned = await vault.earned(user.address);
		// must be ≤ the full funded amount (100 tokens), not more
		expect(earned).to.be.lte(ethers.parseEther("100"));
		// and roughly equal to it (small rounding tolerance)
		expect(earned).to.be.gte(ethers.parseEther("99"));
	});

	it("earned freezes after periodFinish", async function () {
		await vault.connect(user).deposit(ethers.parseEther("10"));
		await vault.connect(owner).notifyRewardAmount(ethers.parseEther("50"), 3600); // 1h
		await ethers.provider.send("evm_increaseTime", [2 * 3600]);
		await ethers.provider.send("evm_mine");
		const e1 = await vault.earned(user.address);
		await ethers.provider.send("evm_increaseTime", [3600]);
		await ethers.provider.send("evm_mine");
		const e2 = await vault.earned(user.address);
		expect(e2).to.equal(e1); // frozen
	});

	it("only the distributor (owner here) can call notifyRewardAmount", async function () {
		await expect(
			vault.connect(stranger).notifyRewardAmount(ethers.parseEther("10"), 3600),
		).to.be.revertedWithCustomError(vault, "OwnableUnauthorizedAccount");
	});

	it("precision: accrued rewards track within 0.01% of expected", async function () {
		await vault.connect(user).deposit(ethers.parseEther("50"));
		const rewardBudget = ethers.parseEther("10");
		const duration = 86400;
		await vault.connect(owner).notifyRewardAmount(rewardBudget, duration);
		// advance half the period
		await ethers.provider.send("evm_increaseTime", [43200]);
		await ethers.provider.send("evm_mine");
		const earned = await vault.earned(user.address);
		const expected = rewardBudget / 2n; // half the period, sole staker
		const diff = earned > expected ? earned - expected : expected - earned;
		// tolerance: less than 0.01% of expected
		expect(diff * 10000n).to.be.lte(expected);
	});

	it("deposit/withdraw/claim flows unchanged", async function () {
		await vault.connect(user).deposit(ethers.parseEther("5"));
		expect(await vault.balanceOf(user.address)).to.equal(ethers.parseEther("5"));
		await vault.connect(user).withdraw(ethers.parseEther("5"));
		expect(await vault.balanceOf(user.address)).to.equal(0);
	});
});
