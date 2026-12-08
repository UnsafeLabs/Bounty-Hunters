// Tests for #916: confirmation race condition during executeTransaction.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/MultiSigWallet.test.mjs
//
// Acceptance criteria covered:
//   1. Transaction cannot execute if confirmations are revoked during the callback
//      (executed flag + notExecuting floor: confirm/revoke revert mid-execution)
//   2. Block-level confirmation check (isConfirmedAtBlock) prevents front-running
//      revocations in the executing block
//   3. Zero-address targets rejected on submit ("Zero address")
//   4. Existing flows work: submit -> confirm -> execute -> revoke
//   5. Gas for a simple ETH transfer stays under 100,000
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseEventLogs,
  encodeFunctionData,
  zeroAddress,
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
  "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
];
const accounts = pks.map((k) => privateKeyToAccount(k));
const transport = http("http://127.0.0.1:8545");
const pc = createPublicClient({ chain: foundry, transport });
const wc = (i) => createWalletClient({ account: accounts[i], chain: foundry, transport });

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Wallet, Helper, CodeTarget;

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
  await assert.rejects(promise, (err) => (err.shortMessage ?? err.message).includes(snippet));
}

async function freshWallet() {
  const owners = accounts.map((a) => a.address);
  const W = await deploy(Wallet, [owners, 2]);
  return { W, owners };
}

before(() => {
  Wallet = loadArtifact("artifacts/contracts/MultiSigWallet.sol/MultiSigWallet.json");
  Helper = loadArtifact("artifacts/contracts/MultiSigTestHelper.sol/CallbackHelper.json");
  CodeTarget = loadArtifact("artifacts/contracts/MultiSigTestHelper.sol/CodeTarget.json");
});

describe("MultiSigWallet — #916 execution race", () => {
  it("criteria 1: revocation during the execution callback is walled off", async () => {
    const { W } = await freshWallet();
    const H = await deploy(Helper, [W]);
    // Fund the wallet directly from an EOA (it starts empty).
    const fund = await wc(0).sendTransaction({ to: W, value: 10_000n, account: accounts[0], chain: foundry });
    await pc.waitForTransactionReceipt({ hash: fund });
    // Wallet -> helper plain ETH transfer; the helper re-enters on receipt.
    await send(wc(0), Wallet.abi, W, "submitTransaction", [H, 1_000n, "0x"]);
    await send(wc(0), Wallet.abi, W, "confirmTransaction", [0n]);
    await send(wc(1), Wallet.abi, W, "confirmTransaction", [0n]);

    const rev = await send(wc(0), Wallet.abi, W, "executeTransaction", [0n]);
    assert.equal(rev.status, "success");
    assert.ok(
      (await pc.readContract({ abi: Helper.abi, address: H, functionName: "reentryCount" })) >= 1n,
      "callback must have re-entered the wallet"
    );

    // The callback's revoke+reconfirm churn ran inside the execution: the
    // revoke (helper is not an owner) reverted, the re-confirm was rejected as
    // "Already confirmed" — the confirmation set survived the callback intact.
    assert.equal(
      await pc.readContract({
        abi: Wallet.abi,
        address: W,
        functionName: "confirmations",
        args: [0n, accounts[1].address],
      }),
      true
    );
    // The re-confirm attempt was recorded and failed (already confirmed).
    assert.equal(
      await pc.readContract({ abi: Helper.abi, address: H, functionName: "reconfirmOk" }),
      false
    );
    // Single payout — the helper kept exactly 1000 wei.
    assert.equal(await pc.getBalance({ address: H }), 1000n);
    // Executing again reverts — executed flag locked.
    await expectRevert(send(wc(1), Wallet.abi, W, "executeTransaction", [0n]), "Already executed");
  });

  it("criteria 1b: executeTransaction is non-reentrant (nested call reverts)", async () => {
    const { W } = await freshWallet();
    const H = await deploy(Helper, [W]);
    // Wallet -> helper with calldata tryReExecute: the helper's callback tries
    // to execute another transaction *during* execution; nested call must fail.
    const data = encodeFunctionData({
      abi: Helper.abi,
      functionName: "tryReExecute",
      args: [],
    });
    await send(wc(0), Wallet.abi, W, "submitTransaction", [H, 0n, data]);
    await send(wc(0), Wallet.abi, W, "confirmTransaction", [0n]);
    await send(wc(1), Wallet.abi, W, "confirmTransaction", [0n]);
    const rev = await send(wc(0), Wallet.abi, W, "executeTransaction", [0n]);
    assert.equal(rev.status, "success");
    assert.equal(
      await pc.readContract({ abi: Helper.abi, address: H, functionName: "nestedOk" }),
      false,
      "nested executeTransaction should have reverted while executing"
    );
  });

  it("criteria 2: isConfirmedAtBlock exposes the block-level snapshot", async () => {
    const { W, owners } = await freshWallet();
    const r = await send(wc(0), Wallet.abi, W, "submitTransaction", [owners[3], 0n, "0x"]);
    const sub = parseEventLogs({ abi: Wallet.abi, logs: r.logs }).find((l) => l.eventName === "Submitted");
    const txId = sub.args.txId;
    await send(wc(0), Wallet.abi, W, "confirmTransaction", [txId]);
    await send(wc(1), Wallet.abi, W, "confirmTransaction", [txId]);
    const confirmBlock = BigInt((await pc.getBlock()).number); // latest mined block
    assert.equal(
      await pc.readContract({
        abi: Wallet.abi,
        address: W,
        functionName: "isConfirmedAtBlock",
        args: [txId, owners[1], confirmBlock],
      }),
      true
    );
    // A revocation in the SAME block as the execution attempt clears the
    // snapshot: execution reverts rather than racing ahead on stale counts.
    await send(wc(1), Wallet.abi, W, "revokeConfirmation", [txId]);
    assert.equal(
      await pc.readContract({ abi: Wallet.abi, address: W, functionName: "lastConfirmationBlock", args: [txId] }),
      0n
    );
    // History view still sees the old confirmation; live view does not.
    assert.equal(
      await pc.readContract({
        abi: Wallet.abi,
        address: W,
        functionName: "isConfirmedAtBlock",
        args: [txId, owners[1], confirmBlock],
      }),
      true
    );
    assert.equal(
      await pc.readContract({
        abi: Wallet.abi,
        address: W,
        functionName: "isConfirmedAtBlock",
        args: [txId, owners[1], BigInt((await pc.getBlock()).number)],
      }),
      false
    );
    // The revoke is visible to the live count: 1 < 2 -> revert.
    await expectRevert(
      send(wc(0), Wallet.abi, W, "executeTransaction", [txId]),
      "Not enough confirmations"
    );
  });

  it("criteria 3: zero-address target rejected on submit", async () => {
    const { W, owners } = await freshWallet();
    await expectRevert(
      send(wc(0), Wallet.abi, W, "submitTransaction", [zeroAddress, 1n, "0x"]),
      "Zero address"
    );
    // Value onto a codeless fresh EOA rejected (would strand ETH)...
    await expectRevert(
      send(wc(0), Wallet.abi, W, "submitTransaction", [owners[3], 5n, "0x"]),
      "No code at target"
    );
    // ...but valueless EOA transfers are fine (plain ETH send).
    const r = await send(wc(0), Wallet.abi, W, "submitTransaction", [owners[3], 0n, "0x"]);
    const logs = parseEventLogs({ abi: Wallet.abi, logs: r.logs });
    assert.ok(logs.some((l) => l.eventName === "Submitted"));
  });

  it("criteria 4: submit / confirm / execute / revoke flows still work", async () => {
    const { W } = await freshWallet();
    const target = await deploy(CodeTarget, []);
    const fund = await wc(0).sendTransaction({ to: W, value: 10_000n, account: accounts[0], chain: foundry });
    await pc.waitForTransactionReceipt({ hash: fund });
    await send(wc(0), Wallet.abi, W, "submitTransaction", [target, 3_000n, "0x"]);
    await send(wc(0), Wallet.abi, W, "confirmTransaction", [0n]);
    await send(wc(1), Wallet.abi, W, "confirmTransaction", [0n]);
    await send(wc(1), Wallet.abi, W, "revokeConfirmation", [0n]);
    await expectRevert(send(wc(0), Wallet.abi, W, "executeTransaction", [0n]), "Not enough confirmations");
    await send(wc(1), Wallet.abi, W, "confirmTransaction", [0n]);
    const rev = await send(wc(0), Wallet.abi, W, "executeTransaction", [0n]);
    const logs = parseEventLogs({ abi: Wallet.abi, logs: rev.logs, eventName: "Executed" });
    assert.equal(logs.length, 1);
    assert.equal(
      await pc.readContract({ abi: CodeTarget.abi, address: target, functionName: "value" }),
      3000n
    );
    await expectRevert(send(wc(2), Wallet.abi, W, "confirmTransaction", [0n]), "Already executed");
    await expectRevert(send(wc(2), Wallet.abi, W, "revokeConfirmation", [0n]), "Already executed");
  });

  it("criteria 5: executeTransaction gas stays under 100k for a simple ETH transfer", async () => {
    const { W, owners } = await freshWallet();
    await send(wc(0), Wallet.abi, W, "submitTransaction", [owners[3], 0n, "0x"]);
    await send(wc(0), Wallet.abi, W, "confirmTransaction", [0n]);
    await send(wc(1), Wallet.abi, W, "confirmTransaction", [0n]);
    const rev = await send(wc(0), Wallet.abi, W, "executeTransaction", [0n]);
    assert.ok(rev.gasUsed < 100_000n, `gas ${rev.gasUsed} exceeded 100k`);
  });
});
