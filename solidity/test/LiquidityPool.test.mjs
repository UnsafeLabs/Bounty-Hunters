// Regression tests for the first-depositor price-manipulation fix in #918.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/LiquidityPool.test.mjs
//
// The suite deploys the compiled artifacts (from `artifacts/`) onto the node and
// exercises the four acceptance-criteria groups: the first-deposit lock, the
// manipulation attempt, the donation attack via direct transfer, and sync()
// recovery (including the emitted Sync event).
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

const ZERO = "0x0000000000000000000000000000000000000000";
const E = 10n ** 18n;
const MINIMUM_LIQUIDITY = 1000n;

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Mock, Pool;

async function deploy(artifact, args = []) {
  const hash = await wc.deployContract({ abi: artifact.abi, bytecode: artifact.bytecode, args, account, chain: foundry });
  const receipt = await pc.waitForTransactionReceipt({ hash });
  return receipt.contractAddress;
}

async function freshPair(fund = 1000n * E) {
  const A = await deploy(Mock, ["Mock A", "MA"]);
  const B = await deploy(Mock, ["Mock B", "MB"]);
  const P = await deploy(Pool, [A, B]);
  for (const token of [A, B]) {
    await wc.writeContract({ abi: Mock.abi, address: token, functionName: "mint", args: [account.address, fund] });
    await wc.writeContract({ abi: Mock.abi, address: token, functionName: "approve", args: [P, fund] });
  }
  return { A, B, P };
}

before(() => {
  Mock = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
  Pool = loadArtifact("artifacts/contracts/LiquidityPool.sol/LiquidityPool.json");
});

describe("LiquidityPool — #918 first-depositor price manipulation fix", () => {
  it("criteria: first deposit locks MINIMUM_LIQUIDITY at address(0), depositor gets the remainder", async () => {
    const { P } = await freshPair();
    await wc.writeContract({ abi: Pool.abi, address: P, functionName: "addLiquidity", args: [100n * E, 100n * E] });

    const lockedAtZero = await pc.readContract({ abi: Pool.abi, address: P, functionName: "balanceOf", args: [ZERO] });
    const depositor = await pc.readContract({ abi: Pool.abi, address: P, functionName: "balanceOf", args: [account.address] });
    const totalSupply = await pc.readContract({ abi: Pool.abi, address: P, functionName: "totalSupply" });

    assert.equal(lockedAtZero, MINIMUM_LIQUIDITY);
    assert.equal(depositor, 100n * E - MINIMUM_LIQUIDITY);
    assert.equal(totalSupply, 100n * E);
  });

  it("criteria: a tiny first deposit is rejected (no free LP-price manipulation)", async () => {
    const { P } = await freshPair(1000n);
    await assert.rejects(
      wc.writeContract({ abi: Pool.abi, address: P, functionName: "addLiquidity", args: [10n, 10n] })
    );
  });

  it("criteria: subsequent deposits mint proportionally to existing reserves", async () => {
    const { A, B, P } = await freshPair();
    await wc.writeContract({ abi: Pool.abi, address: P, functionName: "addLiquidity", args: [100n * E, 100n * E] });
    // Top the depositor back up so the second deposit is fully funded.
    await wc.writeContract({ abi: Mock.abi, address: A, functionName: "mint", args: [account.address, 100n * E] });
    await wc.writeContract({ abi: Mock.abi, address: B, functionName: "mint", args: [account.address, 100n * E] });
    await wc.writeContract({ abi: Mock.abi, address: A, functionName: "approve", args: [P, 100n * E] });
    await wc.writeContract({ abi: Mock.abi, address: B, functionName: "approve", args: [P, 100n * E] });

    await wc.writeContract({ abi: Pool.abi, address: P, functionName: "addLiquidity", args: [50n * E, 50n * E] });
    const depositor = await pc.readContract({ abi: Pool.abi, address: P, functionName: "balanceOf", args: [account.address] });
    // (100e - 1000) + 50e : the second deposit is priced off the reserves.
    assert.equal(depositor, 150n * E - MINIMUM_LIQUIDITY);
  });

  it("criteria: donation via direct transfer does not inflate removeLiquidity payouts", async () => {
    const { A, P } = await freshPair();
    await wc.writeContract({ abi: Pool.abi, address: P, functionName: "addLiquidity", args: [100n * E, 100n * E] });
    const supply = await pc.readContract({ abi: Pool.abi, address: P, functionName: "totalSupply" });
    // Donate 50e of token A straight to the pool (no addLiquidity).
    await wc.writeContract({ abi: Mock.abi, address: A, functionName: "transfer", args: [P, 50n * E] });

    const before = await pc.readContract({ abi: Mock.abi, address: A, functionName: "balanceOf", args: [account.address] });
    await wc.writeContract({ abi: Pool.abi, address: P, functionName: "removeLiquidity", args: [supply - MINIMUM_LIQUIDITY] });
    const after = await pc.readContract({ abi: Mock.abi, address: A, functionName: "balanceOf", args: [account.address] });
    const paid = after - before;
    const reserveBased = (100n * E * (supply - MINIMUM_LIQUIDITY)) / supply;

    // Payout is bounded by the internal reserve, not the inflated balance.
    assert.ok(paid <= reserveBased + 1n);
  });

  it("criteria: sync() folds a donation into reserves and emits a Sync event", async () => {
    const { A, P } = await freshPair();
    await wc.writeContract({ abi: Pool.abi, address: P, functionName: "addLiquidity", args: [50n * E, 50n * E] });
    await wc.writeContract({ abi: Mock.abi, address: A, functionName: "transfer", args: [P, 25n * E] });

    // Before sync, the donation is invisible to the reserves.
    assert.equal(await pc.readContract({ abi: Pool.abi, address: P, functionName: "reserveA" }), 50n * E);

    const hash = await wc.writeContract({ abi: Pool.abi, address: P, functionName: "sync" });
    const receipt = await pc.waitForTransactionReceipt({ hash });

    // After sync, the reserve tracks the real balance.
    assert.equal(await pc.readContract({ abi: Pool.abi, address: P, functionName: "reserveA" }), 75n * E);

    const logs = parseEventLogs({ abi: Pool.abi, logs: receipt.logs, strict: true });
    const syncLog = logs.find((l) => l.eventName === "Sync");
    assert.ok(syncLog, "sync() must emit a Sync event");
    assert.equal(syncLog.args.reserve0, 75n * E);
  });
});
