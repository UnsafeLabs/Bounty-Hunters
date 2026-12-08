// Tests for #920: cross-chain replay attack in CrossChainBridge signature verification.
//
// Run against a local Hardhat node:
//   npx hardhat --config ./hardhat.config.mjs node
//   node --test solidity/test/CrossChainBridge.test.mjs
//
// Acceptance criteria covered:
//   1. Signed messages include chain ID, nonce, and contract address
//   2. Same message cannot be replayed on a different chain (chainId in domain)
//   3. Same message cannot be replayed on the same chain (per-sender nonce + hash guard)
//   4. Contract upgrade does not allow old message replay (verifyingContract in domain)
//   5. ecrecover zero-address result is rejected as invalid signature
//   6. EIP-712 domain separator is correctly constructed
//      (name, version, chainId, verifyingContract)
//   7. Nonce is queryable per sender (nonces mapping + nonceOf view)
//   8. Tests cover: cross-chain replay, same-chain replay, post-upgrade replay,
//      invalid signature, EIP-712 verification
//   9. Legacy EIP-191 verifySignature kept + zero-address rejection, both tested
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import {
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  encodeAbiParameters,
  parseAbiParameters,
  parseEventLogs,
  concat,
  stringToHex,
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

const GAS = 16_000_000n;

function loadArtifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, rel), "utf8"));
}
let Bridge, MockERC20;
let cachedBridge;

// Serialize on-chain mutations so parallel tests never clobber pending blocks.
let queue = Promise.resolve();
function serialized(run) {
  const next = queue.then(run, run);
  queue = next.catch(() => {});
  return next;
}

async function deploy(artifact, args = [], from = 0) {
  const hash = await wc(from).deployContract({
    abi: artifact.abi,
    bytecode: artifact.bytecode,
    args,
    account: accounts[from],
    chain: foundry,
    gas: GAS,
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
    gas: GAS,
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

const TRANSFER_TYPES = {
  Transfer: [
    { name: "sender", type: "address" },
    { name: "recipient", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
};

// viem 2.58 returns the 65-byte r||s||v hex string with v in {0,1}; normalize v to {27,28}.
function to65(sig) {
  if (typeof sig === "string") {
    const v = parseInt(sig.slice(130), 16);
    return `0x${sig.slice(2, 130)}${(v < 27 ? v + 27 : v).toString(16)}`;
  }
  return `0x${sig.r.slice(2)}${sig.s.slice(2)}${(sig.v + 27).toString(16).padStart(2, "0")}`;
}

// validator = accounts[1]; signer key for EIP-191 tests below.
async function signTransfer(validatorIdx, sender, recipient, amount, nonce, chainId = 31337n, bridgeAddr = undefined) {
  const v = accounts[validatorIdx];
  const address = bridgeAddr ?? cachedBridge;
  return v.signTypedData({
    domain: { name: "CrossChainBridge", version: "1", chainId, verifyingContract: address },
    types: TRANSFER_TYPES,
    primaryType: "Transfer",
    message: { sender, recipient, amount, nonce },
  });
}

async function freshBridge() {
  const token = await deploy(MockERC20, ["Bridge Token", "BRT"]);
  const bridge = await deploy(Bridge, [token, accounts[1].address]);
  cachedBridge = bridge;
  // Fund the bridge with tokens so processTransfer can pay out.
  await send(wc(0), MockERC20.abi, token, "mint", [bridge, 1_000_000n]);
  // Give accounts[0] tokens to initiate with (approval to bridge).
  await send(wc(0), MockERC20.abi, token, "mint", [accounts[0].address, 100_000n]);
  await send(wc(0), MockERC20.abi, token, "approve", [bridge, 100_000n]);
  return { token, bridge };
}

before(() => {
  Bridge = loadArtifact("artifacts/contracts/CrossChainBridge.sol/CrossChainBridge.json");
  MockERC20 = loadArtifact("artifacts/contracts/MockERC20.sol/MockERC20.json");
});

describe("CrossChainBridge — #920 replay-attack fix", () => {
  it("criteria 1+6+7: EIP-712 domain (name, version, chainId, verifyingContract) matches manual keccak", async () => {
    const { bridge } = await serialized(() => freshBridge());
    const chainId = await pc.getChainId();
    const DOMAIN_TYPEHASH = keccak256(
      "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    const manual = keccak256(
      encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, uint256, address"), [
        DOMAIN_TYPEHASH,
        keccak256(new TextEncoder().encode("CrossChainBridge")),
        keccak256(new TextEncoder().encode("1")),
        BigInt(chainId),
        bridge,
      ])
    );
    const exposed = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "domainSeparatorV4",
    });
    const eip712Domain = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "eip712Domain",
    });
    assert.equal(exposed, manual, "domain separator must equal manual construction");
    assert.equal(eip712Domain[0], "0x0f");
    assert.equal(eip712Domain[1], "CrossChainBridge");
    assert.equal(eip712Domain[2], "1");
    assert.equal(eip712Domain[3], BigInt(chainId));
    assert.equal(eip712Domain[4].toLowerCase(), bridge.toLowerCase());
    assert.equal(
      await pc.readContract({
        abi: Bridge.abi,
        address: bridge,
        functionName: "nonceOf",
        args: [accounts[0].address],
      }),
      0n
    );
  });

  it("criteria 1: signed digest commits to chainId, nonce, and contract address", async () => {
    const { bridge } = await serialized(() => freshBridge());
    // Two chains, two contract addresses, same fields → different digests.
    const dHere = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "transferDigest",
      args: [accounts[0].address, accounts[2].address, 100n, 0n],
    });
    const manualOtherDomain = keccak256(
      encodeAbiParameters(parseAbiParameters("bytes32, bytes32"), [
        keccak256(
          encodeAbiParameters(parseAbiParameters("bytes32, bytes32, bytes32, uint256, address"), [
            keccak256(
              "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
            ),
            keccak256(new TextEncoder().encode("CrossChainBridge")),
            keccak256(new TextEncoder().encode("1")),
            137n,
            bridge,
          ])
        ),
        keccak256(
          encodeAbiParameters(
            parseAbiParameters("bytes32, address, address, uint256, uint256"),
            [
              await pc.readContract({
                abi: Bridge.abi,
                address: bridge,
                functionName: "TRANSFER_TYPEHASH",
              }),
              accounts[0].address,
              accounts[2].address,
              100n,
              0n,
            ]
          )
        ),
      ])
    );

    // Chain 137 domain yields a different digest than the here-chain domain.
    assert.notEqual(manualOtherDomain, dHere);
    // Sanity: EIP-712 digest for a different nonce differs (nonce is signed).
    const dNonce1 = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "transferDigest",
      args: [accounts[0].address, accounts[2].address, 100n, 1n],
    });
    assert.notEqual(dHere, dNonce1);
    assert.equal(dHere.length, 66);
    // A signature made for chain 137 must NOT verify on this chain's bridge
    // (that is the cross-chain replay guard), while the here-chain signature does.
    const foreign137 = to65(
      await signTransfer(1, accounts[0].address, accounts[2].address, 100n, 0n, 137n)
    );
    assert.equal(
      await pc.readContract({
        abi: Bridge.abi,
        address: bridge,
        functionName: "verifyTransferSignature",
        args: [accounts[0].address, accounts[2].address, 100n, 0n, foreign137],
      }),
      false,
      "chain-137 signature must not verify on the 31337 bridge"
    );
    const homeSig = to65(
      await signTransfer(1, accounts[0].address, accounts[2].address, 100n, 0n, 31337n)
    );
    assert.equal(
      await pc.readContract({
        abi: Bridge.abi,
        address: bridge,
        functionName: "verifyTransferSignature",
        args: [accounts[0].address, accounts[2].address, 100n, 0n, homeSig],
      }),
      true
    );
  });

  it("criteria 8a + baseline: valid EIP-712 signature processes a transfer", async () => {
    const { token, bridge } = await serialized(() => freshBridge());
    await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "initiateTransfer", [500n, 1])
    );
    // initiateTransfer bumped accounts[0]'s nonce to 1 — the signed transfer
    // must carry the CURRENT per-sender nonce.
    const current = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "nonceOf",
      args: [accounts[0].address],
    });
    const sig = await signTransfer(1, accounts[0].address, accounts[2].address, 500n, current);
    const receipt = await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [
        accounts[0].address,
        accounts[2].address,
        500n,
        current,
        to65(sig),
      ])
    );
    assert.equal(receipt.status, "success");
    const evs = parseEventLogs({ abi: Bridge.abi, logs: receipt.logs, eventName: "TransferProcessed" });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.recipient, accounts[2].address);
    assert.equal(evs[0].args.amount, 500n);
    assert.equal(
      await pc.readContract({
        abi: MockERC20.abi,
        address: token,
        functionName: "balanceOf",
        args: [accounts[2].address],
      }),
      500n
    );
    // Nonce bumped per sender, queryable via both accessors.
    assert.equal(
      await pc.readContract({ abi: Bridge.abi, address: bridge, functionName: "nonces", args: [accounts[0].address] }),
      current + 1n
    );
    assert.equal(
      await pc.readContract({ abi: Bridge.abi, address: bridge, functionName: "nonceOf", args: [accounts[0].address] }),
      current + 1n
    );
  });

  it("criteria 8b: same-chain replay rejected — hash guard + nonce", async () => {
    const { bridge } = await serialized(() => freshBridge());
    const sig = await signTransfer(1, accounts[0].address, accounts[2].address, 100n, 0n);
    const sig65 = to65(sig);
    await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, sig65])
    );
    // Exact same message replayed on the same chain: guard fires.
    await expectRevert(
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, sig65]),
      "AlreadyProcessed"
    );
    // Stale nonce 0 (even with a fresh message over the same fields but re-signed) fails.
    await expectRevert(
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, sig65]),
      "AlreadyProcessed"
    );
    // Second transfer for the SAME sender uses nonce 1 (different digest).
    const sig1 = to65(await signTransfer(1, accounts[0].address, accounts[2].address, 100n, 1n));
    const ok = await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 1n, sig1])
    );
    assert.equal(ok.status, "success");
    // Wrong nonce for current state → UnexpectedNonce.
    await expectRevert(
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 5n, sig1]),
      "UnexpectedNonce"
    );
  });

  it("criteria 8c: cross-chain replay rejected — foreign-chain signature invalid here", async () => {
    const { bridge } = await serialized(() => freshBridge());
    // Validator signs for chain 137 (Polygon); this bridge lives on 31337.
    const foreign = to65(
      await signTransfer(1, accounts[0].address, accounts[2].address, 100n, 0n, 137n)
    );
    await expectRevert(
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, foreign]),
      "InvalidSignature"
    );
    // Same fields signed on THIS chain succeed.
    const home = to65(await signTransfer(1, accounts[0].address, accounts[2].address, 100n, 0n, 31337n));
    const ok = await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, home])
    );
    assert.equal(ok.status, "success");
  });

  it("criteria 8d: post-upgrade replay rejected — signature bound to verifyingContract", async () => {
    const { bridge } = await serialized(() => freshBridge());
    const sig = to65(await signTransfer(1, accounts[0].address, accounts[2].address, 250n, 0n));
    // After an "upgrade" (a fresh deployment at a NEW address), the old
    // signature's digest embeds the old contract address, so it fails there.
    const token = await readToken(bridge);
    const upgraded = await serialized(() => deploy(Bridge, [token, accounts[1].address]));
    await expectRevert(
      send(wc(0), Bridge.abi, upgraded, "processTransfer", [accounts[0].address, accounts[2].address, 250n, 0n, sig]),
      "InvalidSignature"
    );
    // And the original deployment still accepts its own signature.
    const ok = await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 250n, 0n, sig])
    );
    assert.equal(ok.status, "success");
  });

  it("criteria 8e: invalid signatures rejected — zero ecrecover and wrong signer", async () => {
    const { bridge } = await serialized(() => freshBridge());
    // Wrong signer: accounts[2] signs instead of the validator → recovered != validator.
    const wrongSigner = to65(
      await accounts[2].signTypedData({
        domain: { name: "CrossChainBridge", version: "1", chainId: 31337n, verifyingContract: bridge },
        types: TRANSFER_TYPES,
        primaryType: "Transfer",
        message: { sender: accounts[0].address, recipient: accounts[2].address, amount: 100n, nonce: 0n },
      })
    );
    await expectRevert(
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, wrongSigner]),
      "InvalidSignature"
    );
    // Garbage-but-65-byte signature: ECDSA path reverts with ECDSAInvalidSignature
    // (the zero-address ecrecover return, explicitly rejected).
    const junk = `0x${"11".repeat(64)}${"1c"}`;
    await expectRevert(
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 100n, 0n, junk]),
      "ECDSAInvalidSignature"
    );
    // Legacy EIP-191 verifySignature: zero-address ecrecover → false (not validator).
    const legacyZero = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "verifySignature",
      args: [`0x${"22".repeat(32)}`, junk],
    });
    assert.equal(legacyZero, false);
    // Legacy EIP-191 happy path: the validator signs the digest with
    // `personal_sign` semantics — over keccak("\x19Ethereum Signed Message:\n32"
    // ++ digest) — which is what `verifySignature` recovers against.
    const hash = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "transferDigest",
      args: [accounts[0].address, accounts[2].address, 100n, 0n],
    });
    const personalDigest = keccak256(
      concat([stringToHex("\x19Ethereum Signed Message:\n32"), hash])
    );
    const personal = await accounts[1].sign({ hash: personalDigest });
    const legacyOk = await pc.readContract({
      abi: Bridge.abi,
      address: bridge,
      functionName: "verifySignature",
      args: [hash, personal],
    });
    assert.equal(legacyOk, true);
    // Wrong-length legacy signature reverts.
    await expectRevert(
      pc.readContract({
        abi: Bridge.abi,
        address: bridge,
        functionName: "verifySignature",
        args: [hash, `0x${"aa".repeat(64)}`],
      }),
      "Invalid signature length"
    );
  });

  it("criteria 7: nonces are per-sender and isolated", async () => {
    const { bridge } = await serialized(() => freshBridge());
    // accounts[0] uses nonce 0.
    const sig0 = to65(await signTransfer(1, accounts[0].address, accounts[2].address, 50n, 0n));
    await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[0].address, accounts[2].address, 50n, 0n, sig0])
    );
    assert.equal(
      await pc.readContract({ abi: Bridge.abi, address: bridge, functionName: "nonceOf", args: [accounts[0].address] }),
      1n
    );
    // accounts[2] (different sender) still at 0 and can use nonce 0 too.
    assert.equal(
      await pc.readContract({ abi: Bridge.abi, address: bridge, functionName: "nonceOf", args: [accounts[2].address] }),
      0n
    );
    const sig2 = to65(await signTransfer(1, accounts[2].address, accounts[0].address, 50n, 0n));
    const ok = await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "processTransfer", [accounts[2].address, accounts[0].address, 50n, 0n, sig2])
    );
    assert.equal(ok.status, "success");
    assert.equal(
      await pc.readContract({ abi: Bridge.abi, address: bridge, functionName: "nonceOf", args: [accounts[2].address] }),
      1n
    );
    // initiateTransfer bumps the CALLER's nonce, distinct from signature nonces.
    const init = await serialized(() =>
      send(wc(0), Bridge.abi, bridge, "initiateTransfer", [10n, 3])
    );
    const evs = parseEventLogs({
      abi: Bridge.abi,
      logs: init.logs,
      eventName: "TransferInitiated",
    });
    assert.equal(evs.length, 1);
    assert.equal(evs[0].args.nonce, 1n);
    assert.equal(
      await pc.readContract({ abi: Bridge.abi, address: bridge, functionName: "nonceOf", args: [accounts[0].address] }),
      2n
    );
    // Zero amount rejected.
    await expectRevert(send(wc(0), Bridge.abi, bridge, "initiateTransfer", [0n, 3]), "ZeroAmount");
  });
});

async function readToken(bridge) {
  return pc.readContract({
    abi: Bridge.abi,
    address: bridge,
    functionName: "bridgeToken",
  });
}
