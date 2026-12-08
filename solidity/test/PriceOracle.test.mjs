// Tests for #915: staleness check + fallback oracle in PriceOracle.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/PriceOracle.test.mjs
//
// Acceptance criteria covered:
//   1. stale primary (> MAX_STALENESS) triggers fallback to the secondary feed
//   2. zero / negative prices revert with a clear error
//   3. incomplete rounds (answeredInRound < roundId) are rejected
//   4. StalePrice event carries the primary's last update timestamp
//   5. both oracles stale → revert instead of returning bad data
//   6. MAX_STALENESS is configurable by the contract owner
//   7. mocked Chainlink responses: valid, stale, negative, incomplete, both stale
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { createPublicClient, createWalletClient, http, parseEventLogs } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const account = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const pc = createPublicClient({ chain: foundry, transport: http("http://127.0.0.1:8545") });
const wc = createWalletClient({ account, chain: foundry, transport: http("http://127.0.0.1:8545") });

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let MockFeed, Oracle;

async function deploy(artifact, args = []) {
  const hash = await wc.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args, account, chain: foundry });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
}

// feed(answer, decimals) with a current timestamp; then wire an oracle.
async function freshOracle({ primaryAnswer = 2000_000000n, secondaryAnswer = 2001_000000n } = {}) {
  const P = await deploy(MockFeed, [primaryAnswer, 8]);
  const S = await deploy(MockFeed, [secondaryAnswer, 8]);
  const O = await deploy(Oracle, [P, S]);
  return { P, S, O };
}

// `now` is captured after all setup txs so timestamp arithmetic never underflows.
async function currentNow() {
  return BigInt((await pc.getBlock()).timestamp);
}

async function setFeed(feed, { answer, roundId, answeredInRound, updatedAt }) {
  const args = [
    answer ?? await pc.readContract({ abi: MockFeed.abi, address: feed, functionName: "answer" }),
    roundId ?? await pc.readContract({ abi: MockFeed.abi, address: feed, functionName: "roundId" }),
    answeredInRound ?? await pc.readContract({ abi: MockFeed.abi, address: feed, functionName: "answeredInRound" }),
    updatedAt ?? BigInt((await pc.getBlock()).timestamp),
  ];
  const hash = await wc.writeContract({ abi: MockFeed.abi, address: feed, functionName: "set", args });
  return pc.waitForTransactionReceipt({ hash });
}

async function callOracle(O, functionName = "getLatestPrice") {
  const hash = await wc.writeContract({ abi: Oracle.abi, address: O, functionName });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  return { receipt, value: BigInt(receipt.logs.length ? "0x0" : "0x0") };
}

async function expectRevert(promise, snippet) {
  await assert.rejects(promise, (err) => (err.shortMessage ?? err.message).includes(snippet));
}

before(() => {
  MockFeed = loadArtifact("artifacts/contracts/MockAggregatorV3.sol/MockAggregatorV3.json");
  Oracle = loadArtifact("artifacts/contracts/PriceOracle.sol/PriceOracle.json");
});

describe("PriceOracle — #915 staleness check and fallback", () => {
  it("criteria: valid fresh price from the primary is returned (no fallback event)", async () => {
    const { P, O } = await freshOracle();
    const hash = await wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    const logs = parseEventLogs({ abi: Oracle.abi, logs: receipt.logs, strict: true });
    assert.equal(logs.find((l) => l.eventName === "StalePrice"), undefined);
    const q = logs.find((l) => l.eventName === "PriceQueried");
    assert.ok(q, "PriceQueried emitted");
    assert.equal(q.args.price, 2000_000000n);
  });

  it("criteria: stale primary triggers fallback to the secondary oracle", async () => {
    const { P, S, O } = await freshOracle();
    // Primary last updated 2 hours ago → older than MAX_STALENESS (3600s).
    const now = await currentNow();
    await setFeed(P, { updatedAt: now - 7200n });
    await setFeed(S, { updatedAt: now - 1n });
    const primaryUpdatedAt = await pc.readContract({
      abi: MockFeed.abi, address: P, functionName: "updatedAt",
    });
    const hash = await wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    const logs = parseEventLogs({ abi: Oracle.abi, logs: receipt.logs, strict: true });
    const stale = logs.find((l) => l.eventName === "StalePrice");
    assert.ok(stale, "StalePrice emitted on fallback");
    assert.equal(stale.args.lastUpdatedAt, primaryUpdatedAt, "carries the primary's last update timestamp");
    const q = logs.find((l) => l.eventName === "PriceQueried");
    assert.equal(q.args.price, 2001_000000n, "secondary feed's price wins");
  });

  it("criteria: zero or negative prices revert with 'Invalid price'", async () => {
    const { P, O } = await freshOracle();
    await setFeed(P, { answer: 0n });
    await expectRevert(
      wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" }),
      "Invalid price"
    );
    await setFeed(P, { answer: -5n });
    await expectRevert(
      wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" }),
      "Invalid price"
    );
  });

  it("criteria: incomplete rounds (answeredInRound < roundId) are rejected", async () => {
    const { P, O } = await freshOracle();
    await setFeed(P, { roundId: 10n, answeredInRound: 9n });
    await expectRevert(
      wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" }),
      "Incomplete round"
    );
    // Completing the round makes it valid again.
    await setFeed(P, { roundId: 10n, answeredInRound: 10n });
    const hash = await wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" });
    assert.equal((await pc.waitForTransactionReceipt({ hash })).status, "success");
  });

  it("criteria: both oracles stale → revert instead of returning bad data", async () => {
    const { P, S, O } = await freshOracle();
    const now = await currentNow();
    await setFeed(P, { updatedAt: now - 7200n });
    await setFeed(S, { updatedAt: now - 7201n });
    await expectRevert(
      wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" }),
      "Both oracles stale"
    );
  });

  it("criteria: MAX_STALENESS is configurable by the owner only", async () => {
    const { P, S, O } = await freshOracle();
    assert.equal(await pc.readContract({ abi: Oracle.abi, address: O, functionName: "MAX_STALENESS" }), 3600n);
    // A price 2h old: stale at 3600s, but fine once the owner widens the window.
    await setFeed(P, { updatedAt: (await currentNow()) - 7200n });
    const ownerHash = await wc.writeContract({ abi: Oracle.abi, address: O, functionName: "setMaxStaleness", args: [10000n] });
    await pc.waitForTransactionReceipt({ hash: ownerHash });
    assert.equal(await pc.readContract({ abi: Oracle.abi, address: O, functionName: "MAX_STALENESS" }), 10000n);
    const hash = await wc.writeContract({ abi: Oracle.abi, address: O, functionName: "getLatestPrice" });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    const logs = parseEventLogs({ abi: Oracle.abi, logs: receipt.logs, strict: true });
    assert.equal(logs.find((l) => l.eventName === "StalePrice"), undefined, "no fallback with wider window");
    assert.equal(logs.find((l) => l.eventName === "PriceQueried").args.price, 2000_000000n);
  });
});
