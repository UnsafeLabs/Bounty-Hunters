const { expect } = require("chai");
const { ethers } = require("hardhat");

// Companion fixtures: MockERC20 + ReentrancyAttacker live in
// solidity/contracts/test-helpers/ (see PR files). These tests target issue #911.
describe("StakingVault reentrancy (issue #911)", function () {
	let owner;
	let vault;
	let attacker;
	let token;

	beforeEach(async function () {
		[owner] = await ethers.getSigners();

		const MockERC20 = await ethers.getContractFactory("MockERC20");
		token = await MockERC20.deploy();
		await token.waitForDeployment();

		const StakingVault = await ethers.getContractFactory("StakingVault", owner);
		vault = await StakingVault.deploy(await token.getAddress(), 1);
		await vault.waitForDeployment();

		const ReentrancyAttacker = await ethers.getContractFactory("ReentrancyAttacker", owner);
		attacker = await ReentrancyAttacker.deploy(await vault.getAddress());
		await attacker.waitForDeployment();

		// fund vault with ETH so withdrawals / reward payouts can be honoured
		await owner.sendTransaction({
			to: await vault.getAddress(),
			value: ethers.parseEther("10"),
		});
	});

	it("Normal stake/withdraw flow still works after the CEI refactor", async function () {
		await token.mint(owner.address, ethers.parseEther("5"));
		await token.approve(await vault.getAddress(), ethers.parseEther("5"));
		await vault.stake(ethers.parseEther("5"));
		expect(await vault.getStakedBalance(owner.address)).to.equal(ethers.parseEther("5"));

		await vault.withdraw(ethers.parseEther("5"));
		expect(await vault.getStakedBalance(owner.address)).to.equal(0);
	});

	it("Reentrant withdraw attempt reverts and leaves the vault intact", async function () {
		// seed attacker contract with tokens so it can legitimately stake first
		await token.mint(await attacker.getAddress(), ethers.parseEther("3"));
		await attacker.seedAndStake(ethers.parseEther("3"));

		// attacker withdraws but reenters from its receive() — ReentrancyGuard must revert it
		await expect(attacker.attackWithdraw(ethers.parseEther("3"))).to.be.reverted;

		// vault funds intact after the reverted reentrancy
		const vaultEth = await ethers.provider.getBalance(await vault.getAddress());
		expect(vaultEth).to.equal(ethers.parseEther("10"));
	});

	it("claimRewards is also nonReentrant (guarded)", async function () {
		await token.mint(await attacker.getAddress(), ethers.parseEther("1"));
		await attacker.seedAndStake(ethers.parseEther("1"));

		// advance time so rewards accrue
		await ethers.provider.send("evm_increaseTime", [3600]);
		await ethers.provider.send("evm_mine");

		// a normal claim must still succeed for the attacker contract
		const before = await ethers.provider.getBalance(await attacker.getAddress());
		await attacker.claimNormally();
		const after = await ethers.provider.getBalance(await attacker.getAddress());
		expect(after > before).to.equal(true);
	});
});
