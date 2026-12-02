const { expect } = require("chai");
const { ethers } = require("hardhat");

// Fixture helper contract: signs an EIP-712 Transfer digest with a chosen key
// (acting as the validator) and drives processTransfer.
describe("CrossChainBridge replay protections (issue #920)", function () {
	let bridge;
	let token;
	let deployer;   // deployer = validator signer
	let recipient;
	let sender;     // the EOA whose nonce is consumed on processTransfer
	let chainId;

	const NAME = "CrossChainBridge";
	const VERSION = "1";

	async function signTransfer(validatorSigner, recipient, amount, transferNonce, expectedChainId, verifyingContract) {
		const domain = {
			name: NAME,
			version: VERSION,
			chainId: expectedChainId,
			verifyingContract,
		};
		const types = {
			Transfer: [
				{ name: "recipient", type: "address" },
				{ name: "amount", type: "uint256" },
				{ name: "transferNonce", type: "uint256" },
				{ name: "targetChain", type: "uint256" },
			],
		};
		const value = { recipient, amount, transferNonce, targetChain: expectedChainId };
		return validatorSigner.signTypedData(domain, types, value);
	}

	beforeEach(async function () {
		[deployer, recipient, sender] = await ethers.getSigners();
		chainId = (await ethers.provider.getNetwork()).chainId;

		const MockERC20Pair = await ethers.getContractFactory("MockERC20Pair");
		token = await MockERC20Pair.deploy("Bridge Token", "BTK");
		await token.waitForDeployment();

		const CrossChainBridge = await ethers.getContractFactory("CrossChainBridge", deployer);
		bridge = await CrossChainBridge.deploy(await token.getAddress(), deployer.address);
		await bridge.waitForDeployment();

		// fund the bridge with tokens so processTransfer can pay recipients
		await token.mint(await bridge.getAddress(), ethers.parseEther("100"));
	});

	it("processes a valid signed transfer once", async function () {
		const amount = ethers.parseEther("1");
		const sig = await signTransfer(deployer, recipient.address, amount, 0n, chainId, await bridge.getAddress());

		const before = await token.balanceOf(recipient.address);
		await bridge.connect(sender).processTransfer(recipient.address, amount, 0n, chainId, sig);
		expect(await token.balanceOf(recipient.address) - before).to.equal(amount);
		// nonce consumed
		expect(await bridge.usedNonces(sender.address)).to.equal(1n);
	});

	it("same-chain replay of the same digest reverts (nonce consumption)", async function () {
		const amount = ethers.parseEther("1");
		const sig = await signTransfer(deployer, recipient.address, amount, 0n, chainId, await bridge.getAddress());
		await bridge.connect(sender).processTransfer(recipient.address, amount, 0n, chainId, sig);
		// replay with the SAME nonce → InvalidNonce
		await expect(
			bridge.connect(sender).processTransfer(recipient.address, amount, 0n, chainId, sig),
		).to.be.revertedWithCustomError(bridge, "InvalidNonce");
	});

	it("a signature valid on chain A cannot be replayed on chain B (wrong chain id)", async function () {
		const amount = ethers.parseEther("1");
		const OTHER_CHAIN = chainId + 1n;
		// signed for another chain (offline attack scenario)
		const sig = await signTransfer(deployer, recipient.address, amount, 0n, OTHER_CHAIN, await bridge.getAddress());
		await expect(
			bridge.connect(sender).processTransfer(recipient.address, amount, 0n, OTHER_CHAIN, sig),
		).to.be.revertedWithCustomError(bridge, "WrongChain");
	});

	it("zero-address ecrecover result is rejected as an invalid signature", async function () {
		// craft a signature that recovers to address(0): v=0/r=0/s=0 variants make
		// ecrecover return 0; normalized v=27 with zeros also yields address(0)
		const amount = ethers.parseEther("1");
		const badSig = "0x" + "00".repeat(65);
		await expect(
			bridge.connect(sender).processTransfer(recipient.address, amount, 0n, chainId, badSig),
		).to.be.revertedWithCustomError(bridge, "InvalidSignature");
	});

	it("post-upgrade replay is prevented by the verifyingContract binding in the domain", async function () {
		// simulate upgrade: redeploy implementation with a different address —
		// the ORIGINAL signature (domain-bound to the old contract) must fail on the new one
		const amount = ethers.parseEther("1");
		const sig = await signTransfer(deployer, recipient.address, amount, 0n, chainId, await bridge.getAddress());

		const CrossChainBridge = await ethers.getContractFactory("CrossChainBridge", deployer);
		const bridgeV2 = await CrossChainBridge.deploy(await token.getAddress(), deployer.address);
		await bridgeV2.waitForDeployment();
		await token.mint(await bridgeV2.getAddress(), ethers.parseEther("100"));

		await expect(
			bridgeV2.connect(sender).processTransfer(recipient.address, amount, 0n, chainId, sig),
		).to.be.revertedWithCustomError(bridgeV2, "InvalidSignature");
	});

	it("front-running a used nonce for a different recipient reverts", async function () {
		const amount = ethers.parseEther("1");
		const sig = await signTransfer(deployer, recipient.address, amount, 0n, chainId, await bridge.getAddress());
		await bridge.connect(sender).processTransfer(recipient.address, amount, 0n, chainId, sig);
		// next expected nonce is 1; passing 0 again with ANY recipient reverts
		await expect(
			bridge.connect(sender).processTransfer(deployer.address, amount, 0n, chainId, sig),
		).to.be.revertedWithCustomError(bridge, "InvalidNonce");
	});
});
