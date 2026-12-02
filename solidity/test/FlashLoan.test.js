const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("FlashLoan hardening (issue #919)", function () {
	let fl, receiver;
	let owner, borrower;

	beforeEach(async function () {
		[owner, borrower] = await ethers.getSigners();
		const MockERC20Pair = await ethers.getContractFactory("MockERC20Pair");
		token = await MockERC20Pair.deploy("FLK", "FLK");
		await token.waitForDeployment();

		const FlashLoan = await ethers.getContractFactory("FlashLoan");
		fl = await FlashLoan.deploy(await token.getAddress(), 5); // 5 bps
		await fl.waitForDeployment();

		await token.mint(owner.address, ethers.parseEther("1000"));
		await token.connect(owner).approve(await fl.getAddress(), ethers.MaxUint256);
		await fl.connect(owner).deposit(ethers.parseEther("100"));

		const FlashReceiver = await ethers.getContractFactory("TestReceiver");
		receiver = await FlashReceiver.deploy(await fl.getAddress());
		await receiver.waitForDeployment();
	});

	it("minimum 1-unit fee prevents free loans for dust amounts", async function () {
		await receiver.execute(1); // 1 wei → 5bps truncates to 0, must charge 1
		expect(await fl.totalFees()).to.equal(1);
	});

	it("loans above 50% of the pool are rejected; at-cap passes", async function () {
		const FlashReceiver = await ethers.getContractFactory("TestReceiver");
		const rx = await FlashReceiver.deploy(await fl.getAddress());
		await rx.waitForDeployment();
		await expect(rx.execute(ethers.parseEther("60")))  // pool 100 → cap 50
			.to.be.revertedWithCustomError(fl, "LoanTooLarge");
		await rx.execute(ethers.parseEther("50")); // exactly at cap OK
	});

	it("deadbeat borrowers cannot keep the funds", async function () {
		const Deadbeat = await ethers.getContractFactory("DeadbeatReceiver");
		const db = await Deadbeat.deploy(await fl.getAddress());
		await db.waitForDeployment();
		await expect(db.execute(ethers.parseEther("10"))).to.be.reverted;
	});

	it("pause disables flash loans; unpausing re-enables them", async function () {
		await fl.setPaused(true);
		await expect(receiver.execute(ethers.parseEther("1")))
			.to.be.revertedWithCustomError(fl, "PausedState");
		await fl.setPaused(false);
		await receiver.execute(ethers.parseEther("1"));
	});

	it("fees accrue exactly to totalFees", async function () {
		const amt = ethers.parseEther("50");
		await receiver.execute(amt);
		expect(await fl.totalFees()).to.equal(amt * 5n / 10000n);
	});
});
