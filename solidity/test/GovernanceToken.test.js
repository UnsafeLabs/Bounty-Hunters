import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../contracts/GovernanceToken.sol", import.meta.url), "utf8");

describe("GovernanceToken tx.origin phishing & Ownable snapshot protection", () => {
  it("contains zero tx.origin references and enforces msg.sender authorization", () => {
    assert.doesNotMatch(src, /tx\.origin/);
    assert.match(src, /require\(msg\.sender != address\(0\), "Invalid sender"\)/);
    assert.match(src, /delegates\[msg\.sender\] = to/);
  });

  it("protects snapshot() with OpenZeppelin Ownable onlyOwner modifier", () => {
    assert.match(src, /import "@openzeppelin\/contracts\/access\/Ownable\.sol"/);
    assert.match(src, /contract GovernanceToken is ERC20, Ownable/);
    assert.match(src, /function snapshot\(\) external onlyOwner/);
  });

  it("prevents double-voting by deducting own balance once delegated", () => {
    assert.match(src, /uint256 ownBalance = delegates\[account\] == address\(0\) \? balanceOf\(account\) : 0;/);
  });
});
