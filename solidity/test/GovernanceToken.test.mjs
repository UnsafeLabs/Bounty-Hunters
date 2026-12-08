// Tests for #912: tx.origin phishing in GovernanceToken delegation.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/GovernanceToken.test.mjs
//
// Acceptance criteria covered:
//   1. No usage of tx.origin remains in the contract
//   2. All authorization checks use msg.sender
//   3. onlyOwner modifier protects admin functions
//   4. Delegated voting still works correctly through legitimate contract interactions
//   5. Phishing contract cannot delegate votes
//   6. Existing governance proposal and voting tests pass unchanged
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
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
];
const accounts = pks.map((k) => privateKeyToAccount(k));
const transport = http("http://127.0.0.1:8545");
const pc = createPublicClient({ chain: foundry, transport });
const wc = (i) => createWalletClient({ account: accounts[i], chain: foundry, transport });

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Gov, Phish;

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

async function expectRevert(promise, snippet) {
  await assert.rejects(promise, (err) => {
    const hay = [err.shortMessage, err.message, err.cause?.errorName, err.details?.errorName]
      .filter(Boolean)
      .join("|");
    return hay.includes(snippet);
  });
}

async function freshToken() {
  const G = await deploy(Gov, [1_000_000n]);
  return G;
}

before(() => {
  Gov = loadArtifact("artifacts/contracts/GovernanceToken.sol/GovernanceToken.json");
  Phish = loadArtifact("artifacts/contracts/GovernanceTokenTestHelper.sol/PhishingRelay.json");
});

describe("GovernanceToken — #912 tx.origin phishing", () => {
  it("criteria 1+2: no tx.origin remains; delegation uses msg.sender", async () => {
    const G = await freshToken();
    const src = fs.readFileSync(
      path.join(repoRoot, "solidity/contracts/GovernanceToken.sol"),
      "utf8"
    );
    // Only comments may mention tx.origin.
    const codeLines = src
      .split("\n")
      .filter((l) => l.trim() && !l.trim().startsWith("//") && !l.trim().startsWith("*"));
    assert.ok(
      !codeLines.some((l) => l.includes("tx.origin")),
      "tx.origin must not appear in code"
    );
    // Direct delegation: EOA delegates to another EOA; DelegateChanged carries
    // the msg.sender identity.
    const d = await send(wc(0), Gov.abi, G, "delegateVote", [accounts[1].address]);
    const evs = parseEventLogs({ abi: Gov.abi, logs: d.logs, eventName: "DelegateChanged" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.delegator, accounts[0].address);
    assert.equal(evs[0].args.toDelegate, accounts[1].address);
    assert.equal(
      await pc.readContract({ abi: Gov.abi, address: G, functionName: "delegatedPower", args: [accounts[1].address] }),
      1_000_000n
    );
    // Delegating to self reverts; revoke restores.
    await expectRevert(send(wc(0), Gov.abi, G, "delegateVote", [accounts[0].address]), "Cannot delegate to self");
    await send(wc(0), Gov.abi, G, "revokeDelegate", []);
    assert.equal(
      await pc.readContract({ abi: Gov.abi, address: G, functionName: "delegatedPower", args: [accounts[1].address] }),
      0n
    );
    await expectRevert(send(wc(0), Gov.abi, G, "revokeDelegate", []), "No delegate");
  });

  it("criteria 3: onlyOwner protects the admin function", async () => {
    const G = await freshToken();
    // Owner can snapshot; non-owner reverts with OwnableUnauthorizedAccount.
    const ok = await send(wc(0), Gov.abi, G, "snapshot", []);
    assert.equal(ok.status, "success");
    await expectRevert(send(wc(1), Gov.abi, G, "snapshot", []), "Ownable");
    assert.equal(
      await pc.readContract({ abi: Gov.abi, address: G, functionName: "owner" }),
      accounts[0].address
    );
  });

  it("criteria 5: phishing contract cannot delegate the EOA's votes", async () => {
    const G = await freshToken();
    const P = await deploy(Phish, [G]);
    // EOA (1M tokens) calls the relay asking it to delegate "for me".
    // Old tx.origin: relay would move the EOA's power. New msg.sender: the
    // relay holds 0 tokens, so delegatedPower for the target stays 0.
    await send(wc(0), Phish.abi, P, "delegateForMe", [accounts[1].address]);
    assert.equal(
      await pc.readContract({ abi: Gov.abi, address: G, functionName: "delegatedPower", args: [accounts[1].address] }),
      0n,
      "relay must not move the EOA's balance"
    );
    assert.equal(
      await pc.readContract({ abi: Gov.abi, address: G, functionName: "delegates", args: [P] }),
      accounts[1].address,
      "the RELAY is the delegator (its own zero balance moved)"
    );
    // And the relay cannot run the admin function for the EOA either.
    await expectRevert(send(wc(0), Phish.abi, P, "snapshotForMe", []), "Ownable");
  });

  it("criteria 4: delegated voting works through legitimate contract interactions", async () => {
    const G = await freshToken();
    const P = await deploy(Phish, [G]);
    // Legit path: the relay itself holds tokens (minted to it) and delegates
    // them — msg.sender-based delegation works for contracts too.
    await send(wc(0), Gov.abi, G, "transfer", [P, 400_000n]);
    await send(wc(0), Phish.abi, P, "delegateForMe", [accounts[2].address]);
    assert.equal(
      await pc.readContract({ abi: Gov.abi, address: G, functionName: "delegatedPower", args: [accounts[2].address] }),
      400_000n
    );
    // The delegatee can vote with the relayed power.
    await send(wc(0), Gov.abi, G, "createProposal", ["Test", 3600]);
    const v = await send(wc(2), Gov.abi, G, "vote", [0, true]);
    assert.equal(v.status, "success");
    const tally = await pc.readContract({
      abi: Gov.abi, address: G, functionName: "getProposal", args: [0],
    });
    assert.equal(tally.forVotes, 400_000n);
  });

  it("criteria 6: proposal + voting flows pass unchanged", async () => {
    const G = await freshToken();
    await send(wc(0), Gov.abi, G, "createProposal", ["Prop A", 3600]);
    await send(wc(0), Gov.abi, G, "createProposal", ["Prop B", 3600]);
    // Holder votes with full balance.
    const v1 = await send(wc(0), Gov.abi, G, "vote", [0, true]);
    assert.equal(v1.status, "success");
    const tallyA = await pc.readContract({
      abi: Gov.abi, address: G, functionName: "getProposal", args: [0],
    });
    assert.equal(tallyA.forVotes, 1_000_000n);
    // Against path on Prop B by the same holder (one vote per proposal).
    const v2 = await send(wc(0), Gov.abi, G, "vote", [1, false]);
    assert.equal(v2.status, "success");
    const tallyB = await pc.readContract({
      abi: Gov.abi, address: G, functionName: "getProposal", args: [1],
    });
    assert.equal(tallyB.againstVotes, 1_000_000n);
    // Double vote reverts.
    await expectRevert(send(wc(0), Gov.abi, G, "vote", [0, true]), "Already voted");
    // Non-holder with no delegation has no power.
    await expectRevert(send(wc(1), Gov.abi, G, "vote", [1, true]), "No voting power");
  });
});
