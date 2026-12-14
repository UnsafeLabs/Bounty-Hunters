import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../contracts/MultiSigWallet.sol", import.meta.url), "utf8");

describe("MultiSigWallet confirmation race & reentrancy protection", () => {
  it("guards confirm, revoke, and execute with notExecuting reentrancy lock", () => {
    assert.match(src, /modifier notExecuting\(\)/);
    assert.match(src, /function confirmTransaction\(uint256 txId\) external onlyOwner notExecuting/);
    assert.match(src, /function revokeConfirmation\(uint256 txId\) external onlyOwner notExecuting/);
    assert.match(src, /function executeTransaction\(uint256 txId\) external onlyOwner notExecuting/);
  });

  it("tracks block-level confirmation snapshots via isConfirmedAtBlock", () => {
    assert.match(src, /mapping\(uint256 => mapping\(address => uint256\)\) public confirmedAtBlock/);
    assert.match(src, /mapping\(uint256 => mapping\(address => uint256\)\) public revokedAtBlock/);
    assert.match(src, /function isConfirmedAtBlock\(uint256 txId, address owner, uint256 blockNumber\)/);
    assert.match(src, /getConfirmationCountAtBlock\(txId, block\.number\) >= required/);
  });

  it("rejects zero-address targets and codeless calldata targets on submitTransaction", () => {
    assert.match(src, /require\(to != address\(0\), "Invalid target address"\)/);
    assert.match(src, /require\(to\.code\.length > 0, "Target has no code"\)/);
  });
});
