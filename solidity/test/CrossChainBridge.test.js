const { expect } = require("chai");
const { ethers } = require("hardhat");

// Hardhat's well-known default account #0/#1/#2 private keys.
const PK = {
  validator: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  other: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  recipient: "0x5de4111afa1a4b94908f83103eb1f1706b681f5a38fc1d4c95cde6e8b6f8d3c9",
};

function signDigest(validator, digest) {
  // The contract calls ecrecover(digest, v, r, s) directly on the EIP-712
  // digest (no personal_sign prefix), so sign the raw 32-byte digest.
  const wallet = new ethers.Wallet(validator.privateKey);
  const sig = wallet.signingKey.sign(digest);
  let v = sig.v;
  if (v < 27) v += 27;
  return ethers.concat([sig.r, sig.s, ethers.toBeHex(v, 1)]);
}

describe("CrossChainBridge replay protection", function () {
  let token, bridge, validator, other, recipient;

  beforeEach(async function () {
    validator = new ethers.Wallet(PK.validator, ethers.provider);
    other = new ethers.Wallet(PK.other, ethers.provider);
    recipient = new ethers.Wallet(PK.recipient, ethers.provider);

    const Token = await ethers.getContractFactory("MockToken");
    token = await Token.deploy();
    await token.waitForDeployment();

    const Bridge = await ethers.getContractFactory("CrossChainBridge");
    bridge = await Bridge.deploy(await token.getAddress(), validator.address);
    await bridge.waitForDeployment();

    // Fund the bridge with tokens.
    await token.transfer(await bridge.getAddress(), 10_000);
  });

  function transferDigest(bridgeAddr, chainId, rec, amount, nonce) {
    const typehash = ethers.keccak256(
      ethers.toUtf8Bytes("Transfer(address recipient,uint256 amount,uint256 nonce)")
    );
    const structHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "address", "uint256", "uint256"],
        [typehash, rec, amount, nonce]
      )
    );
    const domain = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["bytes32", "bytes32", "bytes32", "uint256", "address"],
        [
          ethers.keccak256(ethers.toUtf8Bytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")),
          ethers.keccak256(ethers.toUtf8Bytes("CrossChainBridge")),
          ethers.keccak256(ethers.toUtf8Bytes("1")),
          chainId,
          bridgeAddr,
        ]
      )
    );
    return ethers.keccak256(ethers.concat(["0x1901", domain, structHash]));
  }

  it("processes a valid transfer", async function () {
    const nonce = await bridge.nonces(recipient.address);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const digest = transferDigest(await bridge.getAddress(), chainId, recipient.address, 100, nonce);
    const sig = signDigest(validator, digest);

    await expect(bridge.processTransfer(recipient.address, 100, nonce, sig))
      .to.emit(bridge, "TransferProcessed");
    expect(await token.balanceOf(recipient.address)).to.equal(100);
    expect(await bridge.nonces(recipient.address)).to.equal(1);
  });

  it("rejects same-chain replay (nonce reuse)", async function () {
    const nonce = await bridge.nonces(recipient.address);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const digest = transferDigest(await bridge.getAddress(), chainId, recipient.address, 100, nonce);
    const sig = signDigest(validator, digest);

    await bridge.processTransfer(recipient.address, 100, nonce, sig);
    await expect(bridge.processTransfer(recipient.address, 100, nonce, sig))
      .to.be.revertedWith("Invalid nonce");
  });

  it("rejects cross-chain replay (different chainId)", async function () {
    const nonce = await bridge.nonces(recipient.address);
    const realChainId = (await ethers.provider.getNetwork()).chainId;
    // Sign for a DIFFERENT chain id.
    const wrongChainId = realChainId + 1n;
    const digest = transferDigest(await bridge.getAddress(), wrongChainId, recipient.address, 100, nonce);
    const sig = signDigest(validator, digest);

    await expect(bridge.processTransfer(recipient.address, 100, nonce, sig))
      .to.be.revertedWith("Invalid signature");
  });

  it("rejects replay after contract upgrade (different verifyingContract)", async function () {
    const nonce = await bridge.nonces(recipient.address);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    // Sign for a DIFFERENT contract address.
    const wrongAddr = ethers.Wallet.createRandom().address;
    const digest = transferDigest(wrongAddr, chainId, recipient.address, 100, nonce);
    const sig = signDigest(validator, digest);

    await expect(bridge.processTransfer(recipient.address, 100, nonce, sig))
      .to.be.revertedWith("Invalid signature");
  });

  it("rejects an invalid (non-validator) signature", async function () {
    const nonce = await bridge.nonces(recipient.address);
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const digest = transferDigest(await bridge.getAddress(), chainId, recipient.address, 100, nonce);
    const sig = signDigest(other, digest); // signed by wrong key

    await expect(bridge.processTransfer(recipient.address, 100, nonce, sig))
      .to.be.revertedWith("Invalid signature");
  });

  it("rejects a malformed signature that recovers to zero address", async function () {
    const nonce = await bridge.nonces(recipient.address);
    // 65-byte garbage that ecrecover cannot validate -> returns address(0).
    const badSig = "0x" + "00".repeat(65);
    await expect(bridge.processTransfer(recipient.address, 100, nonce, badSig))
      .to.be.revertedWith("Invalid signature");
  });
});