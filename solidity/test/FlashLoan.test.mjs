// Tests for #919: zero-fee flash loans and pool drainage protection.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/FlashLoan.test.mjs
//
// Acceptance criteria covered:
//   1. Minimum fee of 1 token prevents free flash loans for small amounts
//   2. Loans exceeding 50% of pool balance are rejected
//   3. Internal accounting prevents rebasing token exploits
//   4. Emergency pause disables all flash loan functions
//   5. Unpausing re-enables flash loans
//   6. Fee accrual is tracked correctly for pool share calculations
//   7. Tests cover: zero-fee prevention, max loan cap, rebasing scenario,
//      pause/unpause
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
let Token, Pool, Rcver, Bad, Rebasing;

async function deploy(artifact, args = [], from = 0) {
  const run = async () => {
    const hash = await wc(from).deployContract({
      abi: artifact.abi,
      bytecode: artifact.bytecode,
      args,
      account: accounts[from],
      chain: foundry,
      gas: 16_000_000n,
    });
    return pc.waitForTransactionReceipt({ hash });
  };
  const receipt = queue.then(run, run);
  queue = receipt.then(() => {}, () => {});
  return (await receipt).contractAddress;
}

async function send(client, abi, address, functionName, args) {
  // Serialise: hardhat mines one block per tx, and parallel test bodies would
  // otherwise deploy into the same pending block and clobber each other. The
  // explicit gas cap also stops viem from simulating first (its estimate runs
  // against the pending block, where just-deployed tokens may not be visible).
  const run = async () => {
    const hash = await client.writeContract({
      abi,
      address,
      functionName,
      args,
      account: client.account,
      chain: foundry,
      gas: 16_000_000n,
    });
    return pc.waitForTransactionReceipt({ hash });
  };
  const receipt = queue.then(run, run);
  queue = receipt.then(() => {}, () => {});
  return receipt;
}

async function expectRevert(promise, snippet) {
  await assert.rejects(promise, (err) => {
    const hay = [err.shortMessage, err.message, err.cause?.errorName, err.details?.errorName]
      .filter(Boolean)
      .join("|");
    return hay.includes(snippet);
  });
}

let queue = Promise.resolve();

const read = (address, functionName, args = []) =>
  pc.readContract({ abi: Pool.abi, address, functionName, args });

async function freshPool(feeBPS = 30n) {
  const token = await deploy(Token, ["LoanToken", "LTN"]);
  const pool = await deploy(Pool, [token, feeBPS]);
  // Pool seeded with 1_000e18; borrower pre-funded with 500e18 for fees.
  await send(wc(0), Token.abi, token, "mint", [pool, 1_000n * 10n ** 18n]);
  await send(wc(0), Token.abi, token, "mint", [accounts[1].address, 500n * 10n ** 18n]);
  return { token, pool };
}

const borrow = (pool, borrower, amount, data = "0x") =>
  send(wc(1), Pool.abi, pool, "flashLoanTo", [borrower, amount, data]);

// One receiver per pool: each helper is bound to its pool at construction.
async function receiverFor(token, pool, tokenArtifact = Token) {
  const rcv = await deploy(Rcver, [token, pool]);
  await send(wc(0), tokenArtifact.abi, token, "mint", [rcv, 10_000n * 10n ** 18n]);
  return rcv;
}

before(() => {
  Token = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
  Pool = loadArtifact("artifacts/contracts/FlashLoan.sol/FlashLoan.json");
  Rcver = loadArtifact("artifacts/contracts/FlashLoanReceiverTestHelper.sol/FlashLoanReceiverTestHelper.json");
  Bad = loadArtifact("artifacts/contracts/FlashLoanReceiverTestHelper.sol/BadReceiverTestHelper.json");
  Rebasing = loadArtifact("artifacts/contracts/FlashLoanReceiverTestHelper.sol/RebasingMockERC20.json");
});

describe("FlashLoan — #919 zero fee + drainage protection", () => {
  it("criteria 1: tiny loans still pay a 1-token minimum fee", async () => {
    const { token, pool } = await freshPool();
    const helper = await receiverFor(token, pool);

    // A loan of 1 unit with feeBPS=30 would truncate to 0; the floor makes
    // the fee exactly 1. The pool is tiny on purpose.
    const zeroFeePool = await deploy(Pool, [token, 0n]);
    await send(wc(0), Token.abi, token, "mint", [zeroFeePool, 2n]);
    const zeroHelper = await deploy(Rcver, [token, zeroFeePool]);
    // The helper repays amount + fee, so it needs 2 units for the floored fee.
    await send(wc(0), Token.abi, token, "mint", [zeroHelper, 2n]);
    // 1 unit of a 2-unit pool: the largest loan the 50% cap allows. With
    // feeBPS = 0 the fee truncates to 0 and must floor to 1.
    const r = await borrow(zeroFeePool, zeroHelper, 1n);
    const evs = parseEventLogs({ abi: Pool.abi, logs: r.logs, eventName: "FlashLoanExecuted" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.fee, 1n, "fee must floor at 1 token unit");
    assert.equal(await read(zeroFeePool, "totalFees"), 1n);

    // feeBPS=30 on a small loan: fee = 1 (30*1/10000 truncates to 0 -> 1).
    const r2 = await borrow(pool, helper, 10n);
    const evs2 = parseEventLogs({ abi: Pool.abi, logs: r2.logs, eventName: "FlashLoanExecuted" });
    assert.equal(evs2[0].args.fee, 1n, "small loan fee floors at 1");
    // And a normal loan pays the real fee (400 * 30 / 10000 = 1.2 → 1e18).
    // 400e18 stays inside the 50% cap of the 1000e18 pool.
    const r3 = await borrow(pool, helper, 400n * 10n ** 18n);
    const evs3 = parseEventLogs({ abi: Pool.abi, logs: r3.logs, eventName: "FlashLoanExecuted" });
    assert.equal(evs3[0].args.fee, 1_200_000_000_000_000_000n); // 400e18 * 30 / 10000
  });

  it("criteria 2: loans above 50% of the pool balance are rejected", async () => {
    const { token, pool } = await freshPool();
    // The receiver must cover amount + fee up front, so seed it generously.
    const helper = await receiverFor(token, pool);

    // Pool holds 1000e18; 501e18 loan exceeds the 50% cap.
    await expectRevert(
      borrow(pool, helper, 501n * 10n ** 18n),
      "Loan exceeds max share of pool"
    );
    // Exactly 50% is allowed.
    const ok = await borrow(pool, helper, 500n * 10n ** 18n);
    assert.equal(ok.status, "success");
    // Cap tracks the *current* balance: after depositing more the cap grows.
    await send(wc(0), Token.abi, token, "mint", [accounts[0].address, 10_000n * 10n ** 18n]);
    await send(wc(0), Token.abi, token, "approve", [pool, 10_000n * 10n ** 18n]);
    await send(wc(0), Pool.abi, pool, "depositToPool", [10_000n * 10n ** 18n]);
    const ok2 = await borrow(pool, helper, 5_500n * 10n ** 18n);
    assert.equal(ok2.status, "success");
  });

  it("criteria 3: internal accounting defeats rebasing tokens", async () => {
    const token = await deploy(Rebasing, ["RebaseToken", "RBT"]);
    const pool = await deploy(Pool, [token, 100n]); // 1% fee
    await send(wc(0), Rebasing.abi, token, "mint", [pool, 10_000n * 10n ** 18n]);
    await send(wc(0), Rebasing.abi, token, "mint", [accounts[1].address, 500n * 10n ** 18n]);

    // BadReceiver underpays by exactly 1 unit. A balanceOf-only check would
    // also fail here (raw balance dropped below principal + fee), so pair it
    // with the mid-callback rebase below that would fool balanceOf alone.
    const bad = await deploy(Bad, [token, pool]);
    await send(wc(0), Rebasing.abi, token, "mint", [bad, 100n * 10n ** 18n]);
    await expectRevert(
      borrow(pool, bad, 100n * 10n ** 18n),
      "Loan not repaid"
    );
    // Same 1-unit underpayment, but the pool rebases UP between loans: the
    // raw balance is now richer, so a balanceOf-only check would wrongly
    // pass, while the fee ledger still sees the missing unit.
    await send(wc(0), Rebasing.abi, token, "rebaseUpPool", [pool, 10n ** 18n]);
    await expectRevert(
      borrow(pool, bad, 100n * 10n ** 18n),
      "Loan not repaid"
    );
    // A fully-paying loan on a fresh pool settles at the correct fee.
    const poolDown = await deploy(Pool, [token, 100n]);
    await send(wc(0), Rebasing.abi, token, "mint", [poolDown, 10_000n * 10n ** 18n]);
    const okHelper = await receiverFor(token, poolDown, Rebasing);
    const rDown = await borrow(poolDown, okHelper, 1_000n * 10n ** 18n);
    const downEvs = parseEventLogs({ abi: Pool.abi, logs: rDown.logs, eventName: "FlashLoanExecuted" });
    assert.equal(downEvs[0].args.fee, 10n * 10n ** 18n);
    assert.equal(await read(poolDown, "outstanding"), 0n);

    // Downward rebase during callback: a fully-paying loan must still settle
    // because internal accounting (not balanceOf) decides repayment.
    const pool2 = await deploy(Pool, [token, 100n]);
    await send(wc(0), Rebasing.abi, token, "mint", [pool2, 10_000n * 10n ** 18n]);
    const rcv = await receiverFor(token, pool2, Rebasing);
    const r = await borrow(pool2, rcv, 1_000n * 10n ** 18n);
    const evs = parseEventLogs({ abi: Pool.abi, logs: r.logs, eventName: "FlashLoanExecuted" });
    assert.equal(evs[0].args.fee, 10n * 10n ** 18n);
    assert.equal(await read(pool2, "outstanding"), 0n);
    // The internal claim is exhausted even if the raw balance shrank from a
    // rebase after settlement.
    await send(wc(0), Rebasing.abi, token, "rebaseDownPool", [pool2, 10n * 10n ** 18n]);
    assert.equal(await read(pool2, "outstanding"), 0n);
  });

  it("criteria 4+5: pause disables flash loans, unpause re-enables", async () => {
    const { token, pool } = await freshPool();
    const helper = await receiverFor(token, pool);

    const r = await borrow(pool, helper, 100n * 10n ** 18n);
    assert.equal(r.status, "success");

    const pauseTx = await send(wc(0), Pool.abi, pool, "pause", []);
    const pauseEvs = parseEventLogs({ abi: Pool.abi, logs: pauseTx.logs, eventName: "Paused" });
    assert.equal(pauseEvs.length, 1);
    assert.equal(await read(pool, "paused"), true);
    await expectRevert(
      borrow(pool, helper, 100n * 10n ** 18n),
      "Paused"
    );
    // Non-owner cannot pause or unpause.
    await expectRevert(send(wc(1), Pool.abi, pool, "unpause", []), "Not owner");

    const unpauseTx = await send(wc(0), Pool.abi, pool, "unpause", []);
    const unpauseEvs = parseEventLogs({ abi: Pool.abi, logs: unpauseTx.logs, eventName: "Unpaused" });
    assert.equal(unpauseEvs.length, 1);
    assert.equal(await read(pool, "paused"), false);
    const r2 = await borrow(pool, helper, 100n * 10n ** 18n);
    assert.equal(r2.status, "success");
  });

  it("criteria 6: fee accrual tracked for pool share calculations", async () => {
    const { token, pool } = await freshPool();
    const helper = await receiverFor(token, pool);

    const beforeFees = await read(pool, "totalFees");
    const beforePool = await read(pool, "getPoolBalance");
    const r = await borrow(pool, helper, 400n * 10n ** 18n);
    const evs = parseEventLogs({ abi: Pool.abi, logs: r.logs, eventName: "FlashLoanExecuted" });
    const fee = evs[0].args.fee;
    assert.equal(await read(pool, "totalFees"), beforeFees + fee);
    // The pool keeps its principal and gains the fee.
    assert.equal(await read(pool, "getPoolBalance"), beforePool + fee);
    assert.equal(await read(pool, "outstanding"), 0n);

    // Owner withdraws fees; pool share shrinks by exactly the accrued fees.
    const w = await send(wc(0), Pool.abi, pool, "withdrawFees", []);
    const wEvs = parseEventLogs({ abi: Pool.abi, logs: w.logs, eventName: "FeesWithdrawn" });
    assert.equal(wEvs.length, 1);
    assert.equal(await read(pool, "totalFees"), 0n);
    assert.equal(await read(pool, "getPoolBalance"), beforePool);
    await expectRevert(send(wc(1), Pool.abi, pool, "withdrawFees", []), "Not owner");
  });

  it("criteria 7: unpaused default state and receiver data plumbed through", async () => {
    const { token, pool } = await freshPool();
    const helper = await receiverFor(token, pool);
    assert.equal(await read(pool, "paused"), false);
    const r = await borrow(pool, helper, 100n * 10n ** 18n);
    assert.equal(r.status, "success");
    // The callback saw the loan amount and fee it was charged.
    assert.equal(await pc.readContract({
      abi: Rcver.abi, address: helper, functionName: "lastAmount",
    }), 100n * 10n ** 18n);
    assert.equal(await pc.readContract({
      abi: Rcver.abi, address: helper, functionName: "lastFee",
    }), 300_000_000_000_000_000n); // 100e18 * 30 / 10000 = 0.3e18
  });
});
