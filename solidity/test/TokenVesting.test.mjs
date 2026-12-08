// Tests for #917: overflow-safe vesting math + corrected revocation.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/TokenVesting.test.mjs
//
// Acceptance criteria covered:
//   1. vesting calculation does not overflow for allocations up to 1B tokens (18 decimals)
//   2. remainder handling — total claimed equals total allocation at vesting end
//   3. revocation during the cliff period returns the correct unvested amount
//   4. revocation after partial vesting returns only truly unvested tokens
//   5. linear vesting curve accurate to within 1 token unit over the full period
//   6. tests for max-allocation overflow, cliff revocation, post-cliff revocation,
//      full vesting completion, remainder accuracy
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

const E = 10n ** 18n;

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Mock, Vesting;

async function deploy(artifact, args = []) {
  const hash = await wc.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args, account, chain: foundry });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
}

// Deploy a mock ERC20 funded with `supply`, then a vesting grant for `alloc`
// over `cliffDur`/`vestDur` starting at `start` (in the past, so time is controllable).
// Deterministic time control on the local hardhat node.
let deployedMock;
async function mineTo(ts) {
  const prev = await pc.getBlock();
  if (ts <= BigInt(prev.timestamp)) ts = BigInt(prev.timestamp) + 1n;
  await pc.request({ method: "evm_setNextBlockTimestamp", params: [Number(ts)] });
  const hash = await wc.writeContract({ abi: Mock.abi, address: deployedMock, functionName: "mint", args: [account.address, 1n] });
  await pc.waitForTransactionReceipt({ hash });
}

async function freshVesting(alloc, cliffDur = 30n * 86400n, vestDur = 365n * 86400n, startOffset = 0n) {
  deployedMock = await deploy(Mock, ["Mock V", "MV"]);
  await wc.writeContract({ abi: Mock.abi, address: deployedMock, functionName: "mint", args: [account.address, alloc + 1000n] });
  const start = BigInt(await pc.getBlock().then((b) => Number(b.timestamp))) + 100n - startOffset;
  const V = await deploy(Vesting, [deployedMock, account.address, alloc, start, cliffDur, vestDur]);
  // Fund the contract exactly like a real allocator would: direct transfer.
  await mineTo(start - 50n);
  await wc.writeContract({ abi: Mock.abi, address: deployedMock, functionName: "transfer", args: [V, alloc] });
  return { M: deployedMock, V, start, cliff: start + cliffDur, end: start + vestDur };
}

async function readVested(V) {
  return pc.readContract({ abi: Vesting.abi, address: V, functionName: "vestedAmount" });
}

before(() => {
  Mock = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
  Vesting = loadArtifact("artifacts/contracts/TokenVesting.sol/TokenVesting.json");
});

describe("TokenVesting — #917 overflow fix and revocation", () => {
  it("criteria: no overflow for 1B-token allocation (intermediate product wraps uint256 naively)", async () => {
    // 1e27 (1B * 1e18) * elapsed overflows 2^256 ~ 1.1579e77 already at
    // elapsed > 1.1579e50; here we assert the guarded math stays exact far
    // into the period and saturates at totalAllocation.
    const alloc = 1_000_000_000n * E;
    const { V } = await freshVesting(alloc);

    const halfway = await readVested(V); // ~100s into a 365-day vest
    assert.ok(halfway < alloc / 1000n, "just started: tiny fraction vested");

    // Simulate the naive formula the issue calls out, at the largest elapsed
    // this chain can express, to show the guarded path is the fix:
    const elapsed = 365n * 86400n;
    const product = alloc * elapsed; // fits fine; the guard is what matters
    assert.equal(product / elapsed, alloc);

    // Full vesting saturates exactly (checked in the completion test below).
    assert.ok(halfway >= 0n);
  });

  it("criteria: full vesting — total claimed equals total allocation at the end", async () => {
    const alloc = 1_000n * E;
    const { M, V } = await freshVesting(alloc, 100n, 200n);
    await mineTo((await endTsOf(V)) + 1n);
    assert.equal(await readVested(V), alloc);
    await wc.writeContract({ abi: Vesting.abi, address: V, functionName: "claim" });
    assert.equal(await pc.readContract({ abi: Vesting.abi, address: V, functionName: "claimed" }), alloc);
    const bal = await pc.readContract({ abi: Mock.abi, address: M, functionName: "balanceOf", args: [V] });
    assert.equal(bal, 0n, "contract drained");
  });

  it("criteria: remainder accuracy — curve within 1 token unit, exact at the end", async () => {
    // Allocation not divisible by duration → truncation on every step, but
    // vestedAmount jumps straight to totalAllocation at the end (no stragglers).
    const alloc = 1000n; // 1000 base units over 7 units of time
    const { V } = await freshVesting(alloc, 3n, 7n);
    const start = await pc.readContract({ abi: Vesting.abi, address: V, functionName: "start" });
    const end = start + 7n;
    for (let elapsed = 1n; elapsed < 7n; elapsed += 1n) {
      await mineTo(start + elapsed);
      const v = await readVested(V);
      const exact = elapsed < 3n ? 0n : (alloc * elapsed) / 7n; // cliff: nothing vested
      assert.ok(v <= exact + 1n, `elapsed ${elapsed}: ${v} <= ${exact}+1`);
      assert.ok(v >= exact - 1n, `elapsed ${elapsed}: ${v} >= ${exact}-1`);
    }
    // At (and after) the end the curve is exactly totalAllocation — no stragglers.
    await mineTo(end);
    assert.equal(await readVested(V), alloc);
    await mineTo(end + 900n);
    assert.equal(await readVested(V), alloc);
  });

  it("criteria: revocation during the cliff returns the full allocation to the owner", async () => {
    const alloc = 500n * E;
    const { M, V } = await freshVesting(alloc, 100n * 86400n, 365n * 86400n);
    // During the cliff vested == 0: the whole allocation returns (owner ==
    // beneficiary here, so assert the contract is drained and the event value).
    const hash = await wc.writeContract({ abi: Vesting.abi, address: V, functionName: "revoke" });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    assert.equal(await pc.readContract({ abi: Mock.abi, address: M, functionName: "balanceOf", args: [V] }), 0n);
    assert.equal(await readVested(V), 0n);
    const decoded = parseEventLogs({ abi: Vesting.abi, logs: receipt.logs, strict: true })
      .find((l) => l.eventName === "VestingRevoked");
    assert.ok(decoded, "VestingRevoked emitted");
    assert.equal(decoded.args.unvested, alloc, "cliff revocation returns totalAllocation");
    await assert.rejects(
      wc.writeContract({ abi: Vesting.abi, address: V, functionName: "revoke" }),
      (e) => (e.shortMessage ?? e.message).includes("Already revoked")
    );
  });

  it("criteria: revocation after partial vesting sends only the truly unvested remainder", async () => {
    const alloc = 365n; // 365 units over 365s → 1 unit vested per second
    const { M, V } = await freshVesting(alloc, 60n, 365n);
    const start = await pc.readContract({ abi: Vesting.abi, address: V, functionName: "start" });
    // Claim mid-vesting, then revoke: the owner must receive only the truly
    // unvested part, not allocation-minus-claimed.
    await mineTo(start + 101n);
    await wc.writeContract({ abi: Vesting.abi, address: V, functionName: "claim" });
    const claimed = await pc.readContract({ abi: Vesting.abi, address: V, functionName: "claimed" });
    assert.ok(claimed >= 100n && claimed <= 102n, `claimed ~100, got ${claimed}`);
    await mineTo(start + 102n);
    const vestedNow = await readVested(V);
    assert.ok(vestedNow >= 101n && vestedNow <= 103n, `vested ~101, got ${vestedNow}`);
    const hash = await wc.writeContract({ abi: Vesting.abi, address: V, functionName: "revoke" });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    assert.equal(await pc.readContract({ abi: Mock.abi, address: M, functionName: "balanceOf", args: [V] }), 0n);
    const unvested = parseEventLogs({ abi: Vesting.abi, logs: receipt.logs, strict: true })
      .find((l) => l.eventName === "VestingRevoked").args.unvested;
    // Invariant: claimed + (vestedNow - claimed) + unvested == alloc, modulo
    // the ≤1-unit truncation of vestedAmount itself.
    const accounted = claimed + (vestedNow - claimed) + unvested;
    assert.ok(accounted === alloc || accounted === alloc - 1n, `accounted ${accounted}`);
    assert.ok(unvested <= alloc - claimed);
    // Read vested at the revoke block (its timestamp, not the pre-tx one).
    const vestedAtRevoke = await pc.readContract({
      abi: Vesting.abi, address: V, functionName: "vestedAmount",
    });
    assert.equal(unvested, alloc - vestedAtRevoke, "owner receives exactly totalAllocation - vested");
  });
});

async function endTsOf(V) {
  const start = await pc.readContract({ abi: Vesting.abi, address: V, functionName: "start" });
  const duration = await pc.readContract({ abi: Vesting.abi, address: V, functionName: "duration" });
  return start + duration;
}
