const { expect } = require("chai");
const { ethers } = require("hardhat");

// Tests for issue #916 — MultiSigWallet race-condition hardening.
describe("MultiSigWallet race conditions (issue #916)", function () {
	let wallet;
	let owners; // [0]=proposer/deployer
	let outsider;
	let receiver;

	beforeEach(async function () {
		[owner0, o1, o2, o3, outsider, receiver] = await ethers.getSigners();
		owners = [owner0, o1, o2];
		const MultiSigWallet = await ethers.getContractFactory("MultiSigWallet", owner0);
		wallet = await MultiSigWallet.deploy(owners, 2);
		await wallet.waitForDeployment();
		// fund wallet
		await owner0.sendTransaction({ to: await wallet.getAddress(), value: ethers.parseEther("5") });
	});

	async function submitReceiverTx(value) {
		// receiver is an EOA with no code; pure-ETH transfer passes validation
		return wallet.connect(owner0).submitTransaction(receiver.address, value, "0x");
	}

	it("submit rejects zero-address destinations", async function () {
		await expect(
			wallet.connect(owner0).submitTransaction(ethers.ZeroAddress, 1, "0x"),
		).to.be.revertedWith("Zero-address destination");
	});

	it("submit rejects contract targets without code when calldata present", async function () {
		// a fresh (undeployed) address: no code, but calldata provided
		const dead = "0x1234567890123456789012345678901234567890";
		await expect(
			wallet.connect(owner0).submitTransaction(dead, 1, "0xabcd"),
		).to.be.revertedWith("Contract target has no code");
	});

	it("2-of-3 execute works normally", async function () {
		const txId = await submitReceiverTx(ethers.parseEther("1"));
		await wallet.connect(o1).confirmTransaction(txId);
		await wallet.connect(o2).confirmTransaction(txId);
		const balBefore = await ethers.provider.getBalance(receiver.address);
		await wallet.connect(owner0).executeTransaction(txId);
		const balAfter = await ethers.provider.getBalance(receiver.address);
		expect(balAfter - balBefore).to.equal(ethers.parseEther("1"));
	});

	it("cannot execute with insufficient confirmations", async function () {
		const txId = await submitReceiverTx(ethers.parseEther("1"));
		await wallet.connect(o1).confirmTransaction(txId);
		await expect(wallet.connect(owner0).executeTransaction(txId)).to.be.revertedWith(
			"Not enough confirmations",
		);
	});

	it("revocation before execution blocks execution (race resolved by recount)", async function () {
		const txId = await submitReceiverTx(ethers.parseEther("1"));
		await wallet.connect(o1).confirmTransaction(txId);
		await wallet.connect(o2).confirmTransaction(txId);
		// one revokes after the count was reached
		await wallet.connect(o2).revokeConfirmation(txId);
		// the hardened execute recounts live confirmations → only 1 remains
		await expect(wallet.connect(owner0).executeTransaction(txId)).to.be.revertedWith(
			"Not enough confirmations",
		);
	});

	it("isConfirmedAtBlock reflects the block the confirmation was stamped at", async function () {
		const txId = await submitReceiverTx(ethers.parseEther("1"));
		await wallet.connect(o1).confirmTransaction(txId);
		const stamped = await wallet.confirmedAtBlock(txId, o1.address);
		expect(await wallet.isConfirmedAtBlock(txId, o1.address, stamped)).to.equal(true);
		// a block number before the stamp returns false
		if (stamped > 0n) {
			expect(await wallet.isConfirmedAtBlock(txId, o1.address, stamped - 1n)).to.equal(false);
		}
		// after revoke, historical-stamp check stays true only for blocks before revoke;
		// current-block check returns false because the stamp is cleared
		await wallet.connect(o1).revokeConfirmation(txId);
		expect(await wallet.isConfirmedAtBlock(txId, o1.address, await ethers.provider.getBlockNumber())).to.equal(false);
	});

	it("nested (reentrant) execution attempts revert via the execution lock", async function () {
		// Deploy a malicious "receiver" that calls executeTransaction again on its own transfer
		const CallbackBomb = await ethers.getContractFactory("CallbackBomb");
		const bomb = await CallbackBomb.deploy(await wallet.getAddress());
		await bomb.waitForDeployment();

		// fund bomb context: owners must first whitelist the bomb as a valid contract target
		const txId = await wallet.connect(owner0).submitTransaction(await bomb.getAddress(), 0, "0x");
		await wallet.connect(o1).confirmTransaction(txId);
		await wallet.connect(o2).confirmTransaction(txId);
		await wallet.connect(owner0).executeTransaction(txId); // arms the bomb (registers caller)

		// real transfer: bomb re-enters executeTransaction inside its receive()
		const tx2 = await wallet.connect(owner0).submitTransaction(await bomb.getAddress(), ethers.parseEther("1"), "0x");
		await wallet.connect(o1).confirmTransaction(tx2);
		await wallet.connect(o2).confirmTransaction(tx2);
		await expect(wallet.connect(owner0).executeTransaction(tx2)).to.be.revertedWith(
			"Reentrant call during execution",
		);
	});
});
