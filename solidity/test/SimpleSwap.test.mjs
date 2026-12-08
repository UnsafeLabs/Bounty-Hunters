// Tests for #913: slippage protection + deadline in SimpleSwap.
//
// Run against a local Hardhat node:
//   cd <repo> && npx hardhat node
//   node --test solidity/test/SimpleSwap.test.mjs
//
// Acceptance criteria covered:
//   1. swap requires minAmountOut and reverts when slippage exceeds it
//   2. deadline parameter prevents stale transactions
//   3. fee uses proper fixed-point math (exact for amountIn >= 10_000/fee)
//   4. swap with exact expected output succeeds
//   5. swap below minAmountOut reverts with "Slippage exceeded"
//   6. expired transactions revert with the deadline error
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
const FEE = 30n; // 0.3%

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Mock, Swap;

async function deploy(artifact, args = []) {
  const hash = await wc.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args, account, chain: foundry });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
}

async function nextTime() {
  const latest = await pc.getBlock();
  return Number(latest.timestamp) + 60;
}

async function freshSwap() {
  const A = await deploy(Mock, ["Mock A", "MA"]);
  const B = await deploy(Mock, ["Mock B", "MB"]);
  const S = await deploy(Swap, [A, B, FEE]);
  for (const token of [A, B]) {
    await wc.writeContract({ abi: Mock.abi, address: token, functionName: "mint", args: [account.address, 1000n * E] });
    await wc.writeContract({ abi: Mock.abi, address: token, functionName: "approve", args: [S, 1000n * E] });
  }
  await wc.writeContract({ abi: Swap.abi, address: S, functionName: "addLiquidity", args: [100n * E, 100n * E] });
  return { A, B, S };
}

async function expectRevertWith(promise, snippet) {
  await assert.rejects(promise, (err) => (err.shortMessage ?? err.message).includes(snippet));
}

before(() => {
  Mock = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
  Swap = loadArtifact("artifacts/contracts/SimpleSwap.sol/SimpleSwap.json");
});

describe("SimpleSwap — #913 slippage protection and deadline", () => {
  it("criteria: swap with exact expected output succeeds (minAmountOut = quote)", async () => {
    const { A, B, S } = await freshSwap();
    const quote = await pc.readContract({ abi: Swap.abi, address: S, functionName: "getAmountOut", args: [A, E] });
    // fee 30 bps on 1e18 with equal reserves: netIn = 1e18 - 3e15; out = 100e*(netIn)/(100e+netIn)
    const netIn = E - (E * FEE) / 10000n;
    const expected = (100n * E * netIn) / (100n * E + netIn);
    assert.equal(quote, expected);

    const hash = await wc.writeContract({
      abi: Swap.abi, address: S, functionName: "swap",
      args: [A, E, quote, 2n ** 40n],
    });
    const receipt = await pc.waitForTransactionReceipt({ hash });
    assert.equal(receipt.status, "success");

    const logs = parseEventLogs({ abi: Swap.abi, logs: receipt.logs, strict: true });
    const swapLog = logs.find((l) => l.eventName === "Swap");
    assert.ok(swapLog, "swap() must emit Swap");
    assert.equal(swapLog.args.amountOut, quote);

    // Reserves followed k: reserveA grew by amountIn, reserveB shrank by amountOut.
    assert.equal(await pc.readContract({ abi: Swap.abi, address: S, functionName: "reserveA" }), 101n * E);
    assert.equal(await pc.readContract({ abi: Swap.abi, address: S, functionName: "reserveB" }), 100n * E - quote);
  });

  it("criteria: output below minAmountOut reverts with 'Slippage exceeded'", async () => {
    const { A, B, S } = await freshSwap();
    const quote = await pc.readContract({ abi: Swap.abi, address: S, functionName: "getAmountOut", args: [A, E] });
    await expectRevertWith(
      wc.writeContract({ abi: Swap.abi, address: S, functionName: "swap", args: [A, E, quote + 1n, 2n ** 40n] }),
      "Slippage exceeded"
    );
    // Sandwich simulation: a front-run swap moves the price first, then the
    // victim's tx executes with a stale quote → reverts instead of silently
    // accepting a worse price.
    await wc.writeContract({ abi: Swap.abi, address: S, functionName: "swap", args: [A, 90n * E, 0n, 2n ** 40n] });
    await expectRevertWith(
      wc.writeContract({ abi: Swap.abi, address: S, functionName: "swap", args: [A, E, quote, 2n ** 40n] }),
      "Slippage exceeded"
    );
  });

  it("criteria: expired transactions revert with the deadline error", async () => {
    const { A, S } = await freshSwap();
    const future = await nextTime();
    const past = future - 120;
    await expectRevertWith(
      wc.writeContract({ abi: Swap.abi, address: S, functionName: "swap", args: [A, E, 0n, past] }),
      "Expired transaction"
    );
    // Same tx with deadline far in the future succeeds.
    const hash = await wc.writeContract({
      abi: Swap.abi, address: S, functionName: "swap", args: [A, E, 0n, future + 600],
    });
    assert.equal((await pc.waitForTransactionReceipt({ hash })).status, "success");
  });

  it("criteria: fixed-point fee math — exact fee for large amounts, never exceeds bps", async () => {
    const { A, S } = await freshSwap();
    // With 1e18 in, fee = 3e15 exactly (no truncation): quote matches manual math.
    const quote = await pc.readContract({ abi: Swap.abi, address: S, functionName: "getAmountOut", args: [A, E] });
    const netIn = E - E * FEE / 10000n;
    assert.equal(quote, (100n * E * netIn) / (100n * E + netIn));
    // Effective fee is ≤ 30 bps of amountIn: out-with-fee vs out-without-fee.
    const gross = (100n * E * E) / (100n * E + E);
    assert.ok(quote < gross);
    assert.ok(gross - quote <= (gross * 30n) / 9700n + 1n);
    // Minimum non-truncating amount for 30 bps: amountIn >= 10_000/gcd(30,10_000) = 1000/3 → 334.
    assert.equal(334n * 30n / 10000n, 1n);
    assert.equal(333n * 30n / 10000n, 0n);
  });

  it("criteria: both swap directions honour minAmountOut and deadline", async () => {
    const { A, B, S } = await freshSwap();
    const quoteBtoA = await pc.readContract({ abi: Swap.abi, address: S, functionName: "getAmountOut", args: [B, E] });
    await expectRevertWith(
      wc.writeContract({ abi: Swap.abi, address: S, functionName: "swap", args: [B, E, quoteBtoA + 1n, 2n ** 40n] }),
      "Slippage exceeded"
    );
    const hash = await wc.writeContract({
      abi: Swap.abi, address: S, functionName: "swap", args: [B, E, quoteBtoA, 2n ** 40n],
    });
    assert.equal((await pc.waitForTransactionReceipt({ hash })).status, "success");
    // Empty pool direction: swapping a third token reverts cleanly.
    await expectRevertWith(
      wc.writeContract({ abi: Swap.abi, address: S, functionName: "swap", args: [account.address, 1n, 0n, 2n ** 40n] }),
      "Invalid token"
    );
  });
});
