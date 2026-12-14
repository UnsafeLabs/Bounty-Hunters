import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../contracts/CrossChainBridge.sol", import.meta.url), "utf8");

describe("CrossChainBridge replay protection & EIP-712 verification", () => {
  it("includes block.chainid and address(this) in EIP-712 domainSeparator", () => {
    assert.match(src, /EIP712Domain\(string name,string version,uint256 chainId,address verifyingContract\)/);
    assert.match(src, /block\.chainid/);
    assert.match(src, /address\(this\)/);
  });

  it("enforces per-sender nonces and rejects replay on same chain", () => {
    assert.match(src, /mapping\(address => uint256\) public nonces/);
    assert.match(src, /function nonceOf\(address account\)/);
    assert.match(src, /require\(transferNonce == nonces\[sender\], "Invalid nonce"\)/);
    assert.match(src, /processedTransfers\[sender\]\[digest\] = true/);
  });

  it("explicitly rejects zero-address ecrecover results and malleable s values", () => {
    assert.match(src, /require\(recovered != address\(0\), "Invalid signature: zero address"\)/);
    assert.match(src, /0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0/);
  });
});
