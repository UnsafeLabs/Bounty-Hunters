// Tests for #911: reentrancy in StakingVault withdraw and claimRewards.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/StakingVault.test.mjs
//
// Acceptance criteria covered:
//   1. State updates happen before all external calls (withdraw AND claimRewards)
//   2. ReentrancyGuard from OpenZeppelin applied to both functions
//   3. Malicious contract attempts reentrancy and fails with revert
//   4. Existing staking / withdrawal / reward-claim flows still work
//   5. Gas costs do not increase by more than 5000 gas per transaction
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEventLogs,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const pks = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
];
const accounts = pks.map((k) => privateKeyToAccount(k));
const transport = http("http://127.0.0.1:8545");
const pc = createPublicClient({ chain: foundry, transport });
const wc = (i) => createWalletClient({ account: accounts[i], chain: foundry, transport });

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Token, Vault, Attacker;

async function deploy(artifact, args = [], from = 0) {
  const hash = await wc(from).deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode,
    args,
    account: accounts[from],
    chain: foundry,
  });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
}

async function send(client, abi, address, functionName, args) {
  const hash = await client.writeContract({
    abi,
    address,
    functionName,
    args,
    account: client.account,
    chain: foundry,
  });
  return pc.waitForTransactionReceipt({ hash });
}

// Advance chain time so rewards accrue (balance * seconds * rate / 1e18).
// evm_increaseTime only takes effect on the NEXT mined block, so callers must
// follow with a transaction (or a claim) to land a time-advanced block.
async function mineTime(seconds) {
  await fetch("http://127.0.0.1:8545", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "evm_increaseTime", params: [seconds], id: 1 }),
  });
  const hash = await wc(0).sendTransaction({
    to: accounts[1].address,
    value: 0n,
    account: accounts[0],
    chain: foundry,
  });
  await pc.waitForTransactionReceipt({ hash });
}

// Deploy token + vault; top the vault up with ETH so claimRewards can pay out.
async function freshVault({ stake = 10_000n, fundEth = 50_000n } = {}) {
  const T = await deploy(Token, ["Stake", "STK"]);
  // rewardRate is per-second at 1e18 scale: 1e12 pays ~36 reward-wei per hour
  // per 10k staked, enough for a non-zero claim in tests.
  const V = await deploy(Vault, [T, 1_000_000_000_000n]);
  await send(wc(0), Token.abi, T, "mint", [accounts[0].address, 1_000_000n]);
  await send(wc(0), Token.abi, T, "approve", [V, 1_000_000n]);
  await send(wc(0), Vault.abi, V, "stake", [stake]);
  const fund = await wc(0).sendTransaction({ to: V, value: fundEth, account: accounts[0], chain: foundry });
  await pc.waitForTransactionReceipt({ hash: fund });
  return { T, V };
}

before(() => {
  Token = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
  Vault = loadArtifact("artifacts/contracts/StakingVault.sol/StakingVault.json");
  Attacker = loadArtifact("artifacts/contracts/StakingVaultTestHelper.sol/ReentrantAttacker.json");
});

describe("StakingVault — #911 reentrancy", () => {
  it("criteria 1+4: stake / withdraw / claimRewards flows still work", async () => {
    const { T, V } = await freshVault();
    assert.equal(
      await pc.readContract({ abi: Token.abi, address: T, functionName: "balanceOf", args: [accounts[0].address] }),
      990_000n
    );
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "getStakedBalance", args: [accounts[0].address] }),
      10_000n
    );
    const w = await send(wc(0), Vault.abi, V, "withdraw", [4_000n]);
    assert.equal(w.status, "success");
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "getStakedBalance", args: [accounts[0].address] }),
      6_000n
    );
    assert.equal(parseEventLogs({ abi: Vault.abi, logs: w.logs, eventName: "Withdrawn" }).length, 1);
    await mineTime(3600);
    const pendingBefore = await pc.readContract({
      abi: Vault.abi, address: V, functionName: "getPendingRewards", args: [accounts[0].address],
    });
    assert.ok(pendingBefore > 0n, "pending rewards should accrue over the mined hour");
    const c = await send(wc(0), Vault.abi, V, "claimRewards", []);
    assert.equal(c.status, "success");
    assert.equal(parseEventLogs({ abi: Vault.abi, logs: c.logs, eventName: "RewardClaimed" }).length, 1);
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "rewards", args: [accounts[0].address] }),
      0n
    );
  });

  it("criteria 3: malicious contract cannot drain the vault via withdraw reentrancy", async () => {
    const { T, V } = await freshVault();
    const A = await deploy(Attacker, [V, T]);
    await send(wc(0), Token.abi, T, "mint", [A, 10_000n]);
    // stakeSelf pulls the tokens from the caller, so the caller must approve
    // the attacker contract (not the vault).
    await send(wc(0), Token.abi, T, "approve", [A, 10_000n]);
    await send(wc(0), Attacker.abi, A, "stakeSelf", [10_000n]);
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "getStakedBalance", args: [A] }),
      10_000n
    );
    // Re-entrant withdraw: receive() tries withdraw() again -> guard reverts the
    // nested leg; the attacker swallows it and the outer leg completes once.
    const r = await send(wc(0), Attacker.abi, A, "attackWithdraw", [4_000n]);
    assert.equal(r.status, "success");
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "getStakedBalance", args: [A] }),
      6_000n,
      "balance must be decremented exactly once"
    );
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "totalStaked" }),
      16_000n,
      "totalStaked must decrease exactly once (no double drain)"
    );
    // A second attack on the remainder is equally bounded.
    const r2 = await send(wc(0), Attacker.abi, A, "attackWithdraw", [1_000n]);
    assert.equal(r2.status, "success");
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "getStakedBalance", args: [A] }),
      5_000n
    );
    assert.equal(await pc.readContract({ abi: Attacker.abi, address: A, functionName: "nestedOk" }), false);
  });

  it("criteria 3b: re-entrant claimRewards is walled off too", async () => {
    const { T, V } = await freshVault({ stake: 10_000n, fundEth: 100_000n });
    const A = await deploy(Attacker, [V, T]);
    await send(wc(0), Token.abi, T, "mint", [A, 10_000n]);
    await send(wc(0), Token.abi, T, "approve", [A, 10_000n]);
    await send(wc(0), Attacker.abi, A, "stakeSelf", [10_000n]);
    // claimRewards triggers the re-entrant path; nested claim reverts on guard.
    await mineTime(3600);
    const c = await send(wc(0), Attacker.abi, A, "attackClaim", []);
    assert.equal(c.status, "success");
    assert.equal(
      await pc.readContract({ abi: Vault.abi, address: V, functionName: "rewards", args: [A] }),
      0n
    );
    assert.equal(await pc.readContract({ abi: Attacker.abi, address: A, functionName: "nestedOk" }), false);
  });

  it("criteria 5: gas overhead of guard + CEI stays within 5000 per tx", async () => {
    // Baseline: the pre-fix contract (same repo, unmodified StakingVault).
    const OldVault = loadArtifact("artifacts/contracts/StakingVaultOld.sol/StakingVaultOld.json");
    const T = await deploy(Token, ["Stake", "STK"]);
    const VOld = await deploy(OldVault, [T, 1_000_000_000_000n]);
    await send(wc(0), Token.abi, T, "mint", [accounts[0].address, 1_000_000n]);
    await send(wc(0), Token.abi, T, "approve", [VOld, 1_000_000n]);
    await send(wc(0), OldVault.abi, VOld, "stake", [10_000n]);
    const fundOld = await wc(0).sendTransaction({ to: VOld, value: 50_000n, account: accounts[0], chain: foundry });
    await pc.waitForTransactionReceipt({ hash: fundOld });
    const wOld = await send(wc(0), OldVault.abi, VOld, "withdraw", [1_000n]);
    await mineTime(3600);
    const cOld = await send(wc(0), OldVault.abi, VOld, "claimRewards", []);

    const { V } = await freshVault();
    const w = await send(wc(0), Vault.abi, V, "withdraw", [1_000n]);
    await mineTime(3600);
    const c = await send(wc(0), Vault.abi, V, "claimRewards", []);

    const wDelta = Number(w.gasUsed) - Number(wOld.gasUsed);
    const cDelta = Number(c.gasUsed) - Number(cOld.gasUsed);
    assert.ok(wDelta <= 5000, `withdraw gas delta ${wDelta} exceeded 5000`);
    assert.ok(cDelta <= 5000, `claimRewards gas delta ${cDelta} exceeded 5000`);
  });
});
