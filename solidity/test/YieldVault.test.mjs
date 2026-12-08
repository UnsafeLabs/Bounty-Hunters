// Tests for #914: phantom reward accrual after period expiry in YieldVault.
//
// Run against a local Hardhat node:
//   npx hardhat node
//   node --test solidity/test/YieldVault.test.mjs
//
// Acceptance criteria covered:
//   1. No phantom rewards accrue after the reward period ends
//   2. rewardPerToken returns the correct value during AND after the period
//   3. earned returns zero additional rewards after period expiry
//   4. Only the authorized distributor can call notifyRewardAmount
//   5. Precision loss in the reward rate is below 0.01%
//   6. Existing deposit / withdrawal / claim flows still function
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
let YV, Tok;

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

async function ts() {
  const b = await pc.getBlock();
  return Number(b.timestamp);
}

// evm_increaseTime only affects the next mined block: bump the offset, then
// mine an empty block so subsequent txs/views observe the new timestamp.
async function advance(secs) {
  await pc.request({ method: "evm_increaseTime", params: [secs] });
  await pc.request({ method: "evm_mine", params: [] });
}

// deploys a fresh vault + tokens and returns handles. `user` is accounts[1],
// `distributor` is accounts[0] (constructor sender).
async function freshVault() {
  const tok = await deploy(Tok, ["Reward", "RWD"]);
  const stake = await deploy(Tok, ["Stake", "STK"]);
  const yv = await deploy(YV, [stake, tok]);
  return { tok, stake, yv };
}

// deposits `amount` of staking token for user 1 (so user 1 owns the whole
// supply) and funds the vault with reward tokens.
async function setupDepositor({ tok, stake, yv }, amount = 1000n) {
  for (const acct of [accounts[0], accounts[1]]) {
    await send(wc(0), Tok.abi, stake, "mint", [acct.address, amount * 10n]);
    await send(wc(0), Tok.abi, tok, "mint", [acct.address, amount * 10n]);
  }
  await send(wc(0), Tok.abi, tok, "mint", [yv, amount * 10n]);
  await send(wc(1), Tok.abi, stake, "approve", [yv, amount * 10n]);
  await send(wc(1), YV.abi, yv, "deposit", [amount]);
}

before(() => {
  YV = loadArtifact("artifacts/contracts/YieldVault.sol/YieldVault.json");
  Tok = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
});

describe("YieldVault — #914 phantom reward accrual", () => {
  it("criteria 1+2+3: accrue during period, freeze after expiry, zero post-expiry", async () => {
    const f = await freshVault();
    await setupDepositor(f);

    // Distributor starts a 1000s period emitting 1000 tokens => exactly 1 token/s.
    await send(wc(0), YV.abi, f.yv, "notifyRewardAmount", [1000n, 1000n]);
    const periodFinish = await pc.readContract({
      abi: YV.abi,
      address: f.yv,
      functionName: "periodFinish",
    });
    const lastUpdate = await pc.readContract({
      abi: YV.abi,
      address: f.yv,
      functionName: "lastUpdateTime",
    });
    const finish = Number(periodFinish);
    assert.equal(finish, Number(lastUpdate) + 1000);

    const earned = async () =>
      pc.readContract({
        abi: YV.abi,
        address: f.yv,
        functionName: "earned",
        args: [accounts[1].address],
      });
    const rpt = () =>
      pc.readContract({ abi: YV.abi, address: f.yv, functionName: "rewardPerToken" });

    // --- during the period: accrual tracks elapsed time (~1 token/s) ---
    await advance(500);
    const at500 = await earned();
    assert.ok(at500 > 499n && at500 < 501n, `~500 tokens got ${at500}`);

    await advance(100);
    const at600 = await earned();
    assert.ok(at600 > at500, "accrual continues during the period");
    assert.ok(await rpt() > 0n, "rewardPerToken grows during the period");

    // --- cross the period end, then freeze ---
    await advance(finish - Number(await ts()) + 50); // land ~50s past periodFinish
    const frozen = await earned();
    const frozenRpt = await rpt();
    assert.ok(frozen > at600, "still accruing right up to periodFinish");

    await advance(1000); // long after expiry
    assert.equal(await earned(), frozen, "earned frozen after expiry");
    assert.equal(await rpt(), frozenRpt, "rewardPerToken frozen after expiry");

    // A NEW depositor after expiry must not collect phantom rewards.
    await send(wc(2), Tok.abi, f.stake, "mint", [accounts[2].address, 5000n]);
    await send(wc(2), Tok.abi, f.stake, "approve", [f.yv, 5000n]);
    await send(wc(2), YV.abi, f.yv, "deposit", [500n]);
    await advance(600);
    assert.equal(
      await pc.readContract({
        abi: YV.abi,
        address: f.yv,
        functionName: "earned",
        args: [accounts[2].address],
      }),
      0n,
      "post-expiry deposit earns nothing"
    );
  });

  it("criteria 4: only the authorized distributor can notifyRewardAmount", async () => {
    const f = await freshVault();
    assert.equal(
      await pc.readContract({
        abi: YV.abi,
        address: f.yv,
        functionName: "rewardDistributor",
      }),
      accounts[0].address
    );
    // Random EOA: rejected.
    await expectRevert(send(wc(1), YV.abi, f.yv, "notifyRewardAmount", [100n, 100n]), "NotRewardDistributor");
    // Distributor: accepted.
    const ok = await send(wc(0), YV.abi, f.yv, "notifyRewardAmount", [100n, 100n]);
    assert.equal(ok.status, "success");
    // Distributor rotation: old distributor loses the right, new one gains it.
    const rot = await send(wc(0), YV.abi, f.yv, "setRewardDistributor", [accounts[1].address]);
    const evs = parseEventLogs({ abi: YV.abi, logs: rot.logs, eventName: "RewardDistributorUpdated" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.distributor, accounts[1].address);
    await expectRevert(send(wc(0), YV.abi, f.yv, "notifyRewardAmount", [100n, 100n]), "NotRewardDistributor");
    assert.equal((await send(wc(1), YV.abi, f.yv, "notifyRewardAmount", [100n, 100n])).status, "success");
    // Non-distributor cannot rotate either.
    await expectRevert(send(wc(2), YV.abi, f.yv, "setRewardDistributor", [accounts[2].address]), "NotRewardDistributor");
  });

  it("criteria 5: sub-1-token/second rates accrue with <0.01% error", async () => {
    const f = await freshVault();
    await setupDepositor(f); // user 1 owns the entire supply (1000n)

    // Rate = 1 token / 3e18 seconds: the naive integer reward/duration
    // truncates to ZERO, yet over DT = 3000s the sole holder of 1000 staked
    // tokens should earn exactly 1000 tokens (the whole period emission).
    const REWARD = 1_000_000_000_000_000_000n; // 1e18 = 1 token
    const DURATION = 3_000_000_000_000_000_000n; // 3e18 seconds
    await send(wc(0), YV.abi, f.yv, "notifyRewardAmount", [REWARD, DURATION]);
    const scaled = await pc.readContract({
      abi: YV.abi,
      address: f.yv,
      functionName: "periodRewardAmount",
    });
    assert.equal(scaled, REWARD);

    const DT = 3000;
    await advance(DT);
    const r1 = await pc.readContract({
      abi: YV.abi,
      address: f.yv,
      functionName: "rewardPerToken",
    });
    const r0 = await pc.readContract({
      abi: YV.abi,
      address: f.yv,
      functionName: "rewardPerTokenStored",
    });
    // Per-token delta keeps 1e18 precision bits: 1000 tokens over 1000
    // supply => 1e18 per token.
    const delta = r1 - r0;
    assert.equal(delta, 1_000_000_000_000_000_000n, `per-token delta must be 1e18, got ${delta}`);
    const got = await pc.readContract({
      abi: YV.abi,
      address: f.yv,
      functionName: "earned",
      args: [accounts[1].address],
    });
    // Exact rational accrual for the sole holder: REWARD * DT / DURATION.
    const expected = (REWARD * BigInt(DT)) / DURATION;
    assert.equal(got, 1000n, `earned must be exactly 1000 tokens, got ${got}`);
    assert.equal(expected, 1000n, "exact rational accrual is 1000 tokens");
    const errPpm = (got > expected ? got - expected : expected - got) * 1_000_000n / expected;
    assert.ok(errPpm < 100n, `error must be <0.01% (100ppm), got ${errPpm}ppm`);

    // The stored rate must beat naive truncation: reward/duration == 0 here.
    assert.equal(REWARD / DURATION, 0n, "naive integer rate would truncate to zero");
  });

  it("criteria 6: deposit / withdraw / claim flows still function", async () => {
    const f = await freshVault();
    await setupDepositor(f, 1000n);

    // Deposit event + bookkeeping.
    assert.equal(
      await pc.readContract({ abi: YV.abi, address: f.yv, functionName: "balanceOf", args: [accounts[1].address] }),
      1000n
    );
    assert.equal(
      await pc.readContract({ abi: YV.abi, address: f.yv, functionName: "totalSupply" }),
      1000n
    );

    // Reward period + claim path with RewardPaid event.
    await send(wc(0), YV.abi, f.yv, "notifyRewardAmount", [100n, 100n]);
    await advance(120);
    const before = await pc.readContract({
      abi: YV.abi,
      address: f.tok,
      functionName: "balanceOf",
      args: [accounts[1].address],
    });
    const rc = await send(wc(1), YV.abi, f.yv, "claimReward", []);
    const evs = parseEventLogs({ abi: YV.abi, logs: rc.logs, eventName: "RewardPaid" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.user, accounts[1].address);
    assert.ok(evs[0].args.reward > 0n);
    const after = await pc.readContract({
      abi: YV.abi,
      address: f.tok,
      functionName: "balanceOf",
      args: [accounts[1].address],
    });
    assert.equal(after - before, evs[0].args.reward, "reward tokens transferred");
    assert.equal(
      await pc.readContract({
        abi: YV.abi,
        address: f.yv,
        functionName: "earned",
        args: [accounts[1].address],
      }),
      0n,
      "earned resets after claim"
    );

    // Withdraw event + bookkeeping.
    const wd = await send(wc(1), YV.abi, f.yv, "withdraw", [400n]);
    const wevs = parseEventLogs({ abi: YV.abi, logs: wd.logs, eventName: "Withdrawn" });
    assert.equal(wevs.length, 1);
    assert.equal(wevs[0].args.amount, 400n);
    assert.equal(
      await pc.readContract({
        abi: YV.abi,
        address: f.yv,
        functionName: "totalSupply",
      }),
      600n
    );
    // Guards.
    await expectRevert(send(wc(1), YV.abi, f.yv, "deposit", [0n]), "CannotDepositZero");
    await expectRevert(send(wc(1), YV.abi, f.yv, "withdraw", [0n]), "CannotWithdrawZero");
  });
});
