const { expect } = require("chai");
const { ethers } = require("hardhat");

// PhishingAttacker tries to abuse tx.origin by forwarding calls from a victim.
describe("GovernanceToken tx.origin removal (issue #912)", function () {
  let token;
  let owner;      // token admin
  let victim;     // has tokens, interacts with the attacker contract
  let attacker;   // phishing contract

  beforeEach(async function () {
    [owner, victim] = await ethers.getSigners();
    const GovernanceToken = await ethers.getContractFactory("GovernanceToken", owner);
    token = await GovernanceToken.deploy(ethers.parseEther("1000"));
    await token.waitForDeployment();

    const PhishingAttacker = await ethers.getContractFactory("PhishingAttacker", owner);
    attacker = await PhishingAttacker.deploy(await token.getAddress());
    await attacker.waitForDeployment();

    // victim holds tokens (allocated during mint to `owner` — transfer some to victim)
    await token.transfer(victim.address, ethers.parseEther("10"));
  });

  it("Snapshot is restricted to the owner (Ownable), not any tx.origin matching admin", async function () {
    await expect(token.connect(victim).snapshot()).to.be.revertedWithCustomError(
      token, "OwnableUnauthorizedAccount",
    );
    await expect(token.connect(owner).snapshot()).to.not.be.reverted;
  });

  it("A phishing contract cannot delegate the victim's votes (msg.sender semantics)", async function () {
    // victim is tricked into calling the attacker contract, which calls delegateVote internally
    await token.connect(victim).approve(await attacker.getAddress(), 0); // warm-up (no-op)
    await attacker.connect(victim).phishDelegate(victim.address);

    // With msg.sender semantics the phishing contract becomes the delegator —
    // the VICTIM's voting power was NOT redirected away from her.
    const victimPowerBefore = await token.getVotingPower(victim.address);
    // victim still retains her full balance-based voting power
    expect(victimPowerBefore).to.equal(ethers.parseEther("10"));
    // and the attack did not grant the attacker control over the victim's vote
    const attackerDelegate = await token.delegates(await attacker.getAddress());
    expect(attackerDelegate).to.not.equal(victim.address);
  });

  it("Legitimate delegation still works via direct calls", async function () {
    await token.connect(victim).delegateVote(owner.address);
    expect(await token.delegates(victim.address)).to.equal(owner.address);
    // delegated power reflected on the delegate
    expect(await token.getVotingPower(owner.address)).to.equal(
      (await token.balanceOf(owner.address)) + ethers.parseEther("10"),
    );
    // and revoke restores
    await token.connect(victim).revokeDelegate();
    expect(await token.delegates(victim.address)).to.equal(ethers.ZeroAddress);
  });
});
