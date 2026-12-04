// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {CrossChainBridge} from "../contracts/CrossChainBridge.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

contract CrossChainBridgeTest is Test {
    event TransferProcessed(bytes32 indexed transferHash, address indexed recipient, uint256 amount);

    MockERC20 token;
    CrossChainBridge bridge;

    address recipient = address(0xBEEF);
    uint256 constant VALIDATOR_PK = 0xA11CE;
    address validator;
    uint256 constant ATTACKER_PK = 0xBAD;

    uint256 amount = 100 ether;
    uint256 transferNonce = 7;

    function setUp() public {
        validator = vm.addr(VALIDATOR_PK);
        token = new MockERC20();
        bridge = new CrossChainBridge(address(token), validator);
        token.transfer(address(bridge), 10_000 ether);
    }

    function _sign(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _validatorSignature() internal view returns (bytes memory) {
        return _sign(VALIDATOR_PK, bridge.hashTransfer(recipient, amount, transferNonce));
    }

    function testProcessesAValidTransferAndAdvancesTheNonce() public {
        bytes memory signature = _validatorSignature();
        assertTrue(bridge.verifyTransfer(recipient, amount, transferNonce, signature));
        assertEq(bridge.nonces(recipient), 0);

        bridge.processTransfer(recipient, amount, transferNonce, signature);

        assertEq(token.balanceOf(recipient), amount);
        assertEq(bridge.nonces(recipient), 1);
    }

    function testSameChainReplayIsRejected() public {
        bytes memory signature = _validatorSignature();
        bridge.processTransfer(recipient, amount, transferNonce, signature);

        // The very same signature, replayed on the same chain.
        vm.expectRevert(CrossChainBridge.InvalidSignature.selector);
        bridge.processTransfer(recipient, amount, transferNonce, signature);
        assertEq(token.balanceOf(recipient), amount);
    }

    function testCrossChainReplayIsRejected() public {
        bytes memory signature = _validatorSignature();

        uint256 otherChain = block.chainid + 1;
        vm.chainId(otherChain);

        vm.expectRevert(CrossChainBridge.InvalidSignature.selector);
        bridge.processTransfer(recipient, amount, transferNonce, signature);
    }

    function testReplayAfterUpgradeIsRejected() public {
        bytes memory signature = _validatorSignature();

        // A redeployment keeps the token and the validator but lives at a new
        // address, so the old signature must not be usable there.
        CrossChainBridge upgraded = new CrossChainBridge(address(token), validator);
        token.transfer(address(upgraded), 10_000 ether);

        vm.expectRevert(CrossChainBridge.InvalidSignature.selector);
        upgraded.processTransfer(recipient, amount, transferNonce, signature);
        assertEq(token.balanceOf(recipient), 0);
    }

    function testForeignKeyIsRejected() public {
        bytes memory forged = _sign(ATTACKER_PK, bridge.hashTransfer(recipient, amount, transferNonce));

        vm.expectRevert(CrossChainBridge.InvalidSignature.selector);
        bridge.processTransfer(recipient, amount, transferNonce, forged);
    }

    function testZeroAddressRecoveryIsRejected() public {
        // 65 zero bytes is what a malformed signature looks like on the wire;
        // ecrecover returns address(0) for it, which must never match anyone.
        bytes memory malformed = new bytes(65);
        assertFalse(bridge.verifyTransfer(recipient, amount, transferNonce, malformed));

        vm.expectRevert(CrossChainBridge.InvalidSignature.selector);
        bridge.processTransfer(recipient, amount, transferNonce, malformed);
    }

    function testShortSignatureIsRejected() public {
        bytes memory short = hex"deadbeef";
        assertFalse(bridge.verifyTransfer(recipient, amount, transferNonce, short));

        vm.expectRevert(CrossChainBridge.InvalidSignature.selector);
        bridge.processTransfer(recipient, amount, transferNonce, short);
    }

    function testDomainSeparatorIsBoundToContractAndChain() public view {
        (, string memory name, string memory version, uint256 chainId, address verifyingContract, , ) =
            bridge.eip712Domain();

        assertEq(name, "CrossChainBridge");
        assertEq(version, "1");
        assertEq(chainId, block.chainid);
        assertEq(verifyingContract, address(bridge));
    }

    function testDigestChangesWithChainContractAndNonce() public {
        bytes32 original = bridge.hashTransfer(recipient, amount, transferNonce);

        CrossChainBridge other = new CrossChainBridge(address(token), validator);
        assertTrue(original != other.hashTransfer(recipient, amount, transferNonce));

        uint256 before = block.chainid;
        vm.chainId(before + 10);
        assertTrue(original != bridge.hashTransfer(recipient, amount, transferNonce));
        vm.chainId(before);

        vm.prank(recipient);
        bridge.processTransfer(recipient, amount, transferNonce, _validatorSignature());
        assertTrue(original != bridge.hashTransfer(recipient, amount, transferNonce));
    }

    function testLegacyVerifySignatureRejectsZeroAddress() public view {
        bytes32 hash = keccak256("anything");
        assertFalse(bridge.verifySignature(hash, new bytes(65)));

        bytes32 digest = keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", hash));
        assertTrue(bridge.verifySignature(hash, _sign(VALIDATOR_PK, digest)));
    }

    function testInitiateTransferRejectsTheSameChain() public {
        token.approve(address(bridge), amount);
        vm.expectRevert(CrossChainBridge.SameChainTransfer.selector);
        bridge.initiateTransfer(amount, block.chainid);
    }
}
