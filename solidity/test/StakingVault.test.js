const { expect } = require("chai");
const { ethers, network } = require("hardhat");

describe("StakingVault reentrancy", function () {
const REWARD_RATE = 1000000000000n; // 1e12
const STAKE_AMOUNT = ethers.parseEther("1");
const FUND_AMOUNT = ethers.parseEther("10");

async function deploy() {
const [owner, user] = await ethers.getSigners();
const MockERC20 = await ethers.getContractFactory("MockERC20");
const token = await MockERC20.deploy();
await token.waitForDeployment();

const StakingVault = await ethers.getContractFactory("StakingVault");
const vault = await StakingVault.deploy(await token.getAddress(), REWARD_RATE);
await vault.waitForDeployment();

const ReentrancyAttacker = await ethers.getContractFactory("ReentrancyAttacker");
const attacker = await ReentrancyAttacker.deploy(
  await vault.getAddress(),
  await token.getAddress()
);
await attacker.waitForDeployment();

// Fund the vault with ETH so withdraw / claimRewards can pay out.
await owner.sendTransaction({ to: await vault.getAddress(), value: FUND_AMOUNT });

return { owner, user, token, vault, attacker };

}

it("stake and withdraw work normally", async function () {
const { user, token, vault } = await deploy();
await token.mint(user.address, STAKE_AMOUNT);
await token.connect(user).approve(await vault.getAddress(), STAKE_AMOUNT);
await vault.connect(user).stake(STAKE_AMOUNT);
expect(await vault.balances(user.address)).to.equal(STAKE_AMOUNT);

await expect(vault.connect(user).withdraw(STAKE_AMOUNT))
  .to.emit(vault, "Withdrawn")
  .withArgs(user.address, STAKE_AMOUNT);
expect(await vault.balances(user.address)).to.equal(0);
expect(await vault.totalStaked()).to.equal(0);

});

it("claimRewards works normally after time passes", async function () {
const { user, token, vault } = await deploy();
await token.mint(user.address, STAKE_AMOUNT);
await token.connect(user).approve(await vault.getAddress(), STAKE_AMOUNT);
await vault.connect(user).stake(STAKE_AMOUNT);

await network.provider.send("evm_increaseTime", [3600]);
await network.provider.send("evm_mine");

expect(await vault.getPendingRewards(user.address)).to.be.gt(0);
await expect(vault.connect(user).claimRewards()).to.emit(vault, "RewardClaimed");
expect(await vault.rewards(user.address)).to.equal(0);

});

it("reverts on reentrant withdraw and does not drain the vault", async function () {
const { token, vault, attacker } = await deploy();
const vaultAddress = await vault.getAddress();
const attackerAddress = await attacker.getAddress();

await token.mint(attackerAddress, STAKE_AMOUNT);
await attacker.stake(STAKE_AMOUNT);
expect(await vault.balances(attackerAddress)).to.equal(STAKE_AMOUNT);

const vaultEthBefore = await ethers.provider.getBalance(vaultAddress);
await expect(attacker.attackWithdraw(STAKE_AMOUNT)).to.be.reverted;
expect(await ethers.provider.getBalance(vaultAddress)).to.equal(vaultEthBefore);
expect(await vault.balances(attackerAddress)).to.equal(STAKE_AMOUNT);

});

it("reverts on reentrant claimRewards", async function () {
const { token, vault, attacker } = await deploy();
const attackerAddress = await attacker.getAddress();

await token.mint(attackerAddress, STAKE_AMOUNT);
await attacker.stake(STAKE_AMOUNT);

await network.provider.send("evm_increaseTime", [3600]);
await network.provider.send("evm_mine");
expect(await vault.getPendingRewards(attackerAddress)).to.be.gt(0);

await expect(attacker.attackClaimRewards()).to.be.reverted;
// The reverted transaction rolls back, so pending rewards remain.
expect(await vault.getPendingRewards(attackerAddress)).to.be.gt(0);

});
});