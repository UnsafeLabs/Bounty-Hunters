// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {GovernanceToken} from "../contracts/GovernanceToken.sol";

contract GovernanceTokenTest is Test {
    GovernanceToken token;
    address admin = address(0x1111);
    address user1 = address(0x2222);
    address user2 = address(0x3333);
    address attacker = address(0x4444);
    address delegate = address(0x5555);

    function setUp() public {
        vm.prank(admin);
        token = new GovernanceToken(10000 ether);

        // Give tokens to users (admin keeps 8500 ether)
        vm.prank(admin);
        token.transfer(user1, 1000 ether);
        vm.prank(admin);
        token.transfer(user2, 500 ether);
    }

    // Helper to get proposal details
    // Proposal struct: (description, forVotes, againstVotes, endTime, executed)
    function getProposal(uint256 id) internal view returns (string memory, uint256, uint256, uint256, bool) {
        return token.proposals(id);
    }

    // ==================== Basic Functionality Tests ====================

    function testConstructor_InitialSupply() public {
        assertEq(token.totalSupply(), 10000 ether);
        // Admin transferred 1500 ether to users, so has 8500 left
        assertEq(token.balanceOf(admin), 8500 ether);
        assertEq(token.admin(), admin);
    }

    function testConstructor_NameAndSymbol() public {
        assertEq(token.name(), "Governance");
        assertEq(token.symbol(), "GOV");
    }

    // ==================== delegateVote Tests ====================

    function testDelegateVote_Success() public {
        vm.prank(user1);
        token.delegateVote(delegate);

        assertEq(token.delegates(user1), delegate);
        assertEq(token.delegatedPower(delegate), 1000 ether);
        assertEq(token.getVotingPower(delegate), 1000 ether);
        assertEq(token.getVotingPower(user1), 1000 ether);
    }

    function testDelegateVote_CannotDelegateToSelf() public {
        vm.prank(user1);
        vm.expectRevert("Cannot delegate to self");
        token.delegateVote(user1);
    }

    function testDelegateVote_UpdatesPreviousDelegate() public {
        address delegate1 = address(0x6666);
        address delegate2 = address(0x7777);

        vm.prank(user1);
        token.delegateVote(delegate1);
        assertEq(token.delegatedPower(delegate1), 1000 ether);

        vm.prank(user1);
        token.delegateVote(delegate2);

        assertEq(token.delegates(user1), delegate2);
        assertEq(token.delegatedPower(delegate1), 0);
        assertEq(token.delegatedPower(delegate2), 1000 ether);
    }

    function testDelegateVote_EmitsEvent() public {
        vm.prank(user1);
        vm.expectEmit(true, true, false, true);
        emit GovernanceToken.DelegateChanged(user1, delegate);
        token.delegateVote(delegate);
    }

    // ==================== tx.origin Vulnerability Fix Tests ====================
    // These tests verify the FIX for the phishing vulnerability where a malicious contract
    // could trick a user into delegating their voting power using tx.origin

    function testDelegateVote_TxOriginFix_PhishingAttackBlocked() public {
        // This test verifies the FIX for tx.origin vulnerability
        // A malicious contract calls delegateVote on behalf of a user
        // With tx.origin bug: tx.origin = user1, so delegation would go to attacker (stealing user1's voting power)
        // With fix (msg.sender): delegation applies to msg.sender (phishing contract), which has 0 tokens
        // Result: attacker gets 0 delegated power, user1's delegation is unchanged

        // Deploy malicious contract
        PhishingContract phishing = new PhishingContract(address(token));

        // User calls the phishing contract, thinking it's harmless
        // The phishing contract then calls delegateVote on the token with attacker as target
        vm.prank(user1);
        phishing.phishDelegate(attacker);

        // AFTER FIX: The phishing contract (msg.sender) delegates ITS OWN tokens (0) to attacker
        // User1's delegation is NOT affected - user1 still has no delegate
        assertEq(token.delegates(user1), address(0), "User1's delegation should be unchanged (no delegate set)");
        assertEq(token.delegatedPower(attacker), 0, "Attacker should not receive delegated power from user1");
        assertEq(token.delegates(address(phishing)), attacker, "Phishing contract delegates its own (0) tokens to attacker");
        assertEq(token.delegatedPower(attacker), 0, "Attacker gets 0 power because phishing contract has 0 balance");
    }

    function testRevokeDelegate_TxOriginFix_PhishingAttackBlocked() public {
        // First set up a legitimate delegation
        vm.prank(user1);
        token.delegateVote(delegate);
        assertEq(token.delegates(user1), delegate);

        // Deploy malicious contract that tries to revoke delegation
        PhishingContract phishing = new PhishingContract(address(token));

        // User calls phishing contract
        vm.prank(user1);
        vm.expectRevert("No delegate");
        phishing.phishRevoke();

        // AFTER FIX: phishRevoke calls revokeDelegate with msg.sender = phishing contract
        // Phishing contract never had a delegate, so it reverts "No delegate"
        // User1's delegation to 'delegate' remains intact
        assertEq(token.delegates(user1), delegate, "User1's delegation should not be revoked by phishing contract");
    }

    function testSnapshot_TxOriginFix_AdminCheckUsesMsgSender() public {
        // Deploy malicious contract
        PhishingContract phishing = new PhishingContract(address(token));

        // Attacker tries to call snapshot through phishing
        vm.prank(attacker);
        vm.expectRevert("Not admin");
        phishing.phishSnapshot();

        // AFTER FIX: Even if admin calls phishing, msg.sender = phishing != admin, so reverts
        vm.prank(admin);
        vm.expectRevert("Not admin");
        phishing.phishSnapshot();
    }

    // ==================== revokeDelegate Tests ====================

    function testRevokeDelegate_Success() public {
        vm.prank(user1);
        token.delegateVote(delegate);

        vm.prank(user1);
        token.revokeDelegate();

        assertEq(token.delegates(user1), address(0));
        assertEq(token.delegatedPower(delegate), 0);
    }

    function testRevokeDelegate_NoDelegate() public {
        vm.prank(user1);
        vm.expectRevert("No delegate");
        token.revokeDelegate();
    }

    function testRevokeDelegate_EmitsEvent() public {
        vm.prank(user1);
        token.delegateVote(delegate);

        vm.prank(user1);
        vm.expectEmit(true, true, false, true);
        emit GovernanceToken.DelegateChanged(user1, address(0));
        token.revokeDelegate();
    }

    // ==================== snapshot Tests ====================

    function testSnapshot_AdminOnly() public {
        vm.prank(admin);
        token.snapshot(); // Should not revert

        vm.prank(user1);
        vm.expectRevert("Not admin");
        token.snapshot();
    }

    // ==================== getVotingPower Tests ====================

    function testGetVotingPower_Basic() public {
        assertEq(token.getVotingPower(user1), 1000 ether);
        assertEq(token.getVotingPower(user2), 500 ether);
    }

    function testGetVotingPower_WithDelegation() public {
        vm.prank(user1);
        token.delegateVote(delegate);

        // Delegate gets user1's balance as delegated power
        assertEq(token.getVotingPower(delegate), 1000 ether);
        // User1 still has their own balance
        assertEq(token.getVotingPower(user1), 1000 ether);
    }

    function testGetVotingPower_DelegationChain_NotSupported() public {
        // The contract does NOT support transitive delegation chains
        // delegatedPower only tracks direct delegations, not voting power received via delegation
        address delegate1 = address(0x6666);
        address delegate2 = address(0x7777);

        vm.prank(user1);
        token.delegateVote(delegate1); // user1 -> delegate1 (1000)

        // delegate1 has 0 token balance, so delegating to delegate2 gives 0 power
        vm.prank(delegate1);
        token.delegateVote(delegate2); // delegate1 -> delegate2 (0 from delegate1)

        // delegate2 gets 0 (delegate1 has no tokens)
        assertEq(token.getVotingPower(delegate2), 0);
        // delegate1's delegatedPower is NOT cleared (no previous delegate to subtract from)
        // getVotingPower(delegate1) = balanceOf(delegate1) + delegatedPower[delegate1] = 0 + 1000 = 1000
        assertEq(token.getVotingPower(delegate1), 1000 ether);
    }

    // ==================== createProposal Tests ====================

    function testCreateProposal_Success() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        assertEq(proposalId, 0);
        (string memory description, uint256 forVotes, uint256 againstVotes, uint256 endTime, bool executed) = getProposal(0);
        assertEq(description, "Test proposal");
        assertEq(forVotes, 0);
        assertEq(againstVotes, 0);
        assertFalse(executed);
        assertGt(endTime, block.timestamp);
    }

    function testCreateProposal_EmitsEvent() public {
        vm.prank(user1);
        vm.expectEmit(true, true, false, false);
        emit GovernanceToken.ProposalCreated(0, "Test proposal");
        token.createProposal("Test proposal", 3600);
    }

    // ==================== vote Tests ====================

    function testVote_Success_For() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        vm.prank(user1);
        token.vote(proposalId, true);

        (, uint256 forVotes, uint256 againstVotes,,) = getProposal(proposalId);
        assertEq(forVotes, 1000 ether);
        assertEq(againstVotes, 0);
        assertTrue(token.hasVoted(proposalId, user1));
    }

    function testVote_Success_Against() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        vm.prank(user1);
        token.vote(proposalId, false);

        (, uint256 forVotes, uint256 againstVotes,,) = getProposal(proposalId);
        assertEq(forVotes, 0);
        assertEq(againstVotes, 1000 ether);
    }

    function testVote_WithDelegation() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        vm.prank(user1);
        token.delegateVote(delegate);

        vm.prank(delegate);
        token.vote(proposalId, true);

        (, uint256 forVotes,,,) = getProposal(proposalId);
        assertEq(forVotes, 1000 ether);
        assertTrue(token.hasVoted(proposalId, delegate));
    }

    function testVote_AlreadyVoted() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        vm.prank(user1);
        token.vote(proposalId, true);

        vm.prank(user1);
        vm.expectRevert("Already voted");
        token.vote(proposalId, false);
    }

    function testVote_VotingEnded() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 1);

        // Wait for voting to end
        vm.warp(block.timestamp + 2);

        vm.prank(user1);
        vm.expectRevert("Voting ended");
        token.vote(proposalId, true);
    }

    function testVote_NoVotingPower() public {
        address noTokens = address(0x8888);
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        vm.prank(noTokens);
        vm.expectRevert("No voting power");
        token.vote(proposalId, true);
    }

    function testVote_EmitsEvent() public {
        vm.prank(user1);
        uint256 proposalId = token.createProposal("Test proposal", 3600);

        vm.prank(user1);
        vm.expectEmit(true, true, true, true);
        emit GovernanceToken.VoteCast(proposalId, user1, true);
        token.vote(proposalId, true);
    }

    // ==================== Edge Cases ====================

    function testDelegateVote_ZeroAddress() public {
        vm.prank(user1);
        token.delegateVote(address(0));

        assertEq(token.delegates(user1), address(0));
        assertEq(token.delegatedPower(address(0)), 1000 ether);
    }

    function testMultipleDelegations_Independent() public {
        address delegate1 = address(0x6666);
        address delegate2 = address(0x7777);

        vm.prank(user1);
        token.delegateVote(delegate1);

        vm.prank(user2);
        token.delegateVote(delegate2);

        assertEq(token.delegatedPower(delegate1), 1000 ether);
        assertEq(token.delegatedPower(delegate2), 500 ether);
    }

    function testTransferAfterDelegation_StaleDelegatedPower() public {
        // The contract does NOT auto-update delegatedPower on token transfers
        // This is a known limitation of the current design
        // getVotingPower(account) = balanceOf(account) + delegatedPower[account]
        // For delegate: balanceOf(delegate) = 0, so getVotingPower returns stale delegatedPower
        vm.prank(user1);
        token.delegateVote(delegate);
        assertEq(token.delegatedPower(delegate), 1000 ether);

        // Transfer tokens away
        vm.prank(user1);
        token.transfer(user2, 500 ether);

        // delegatedPower does NOT update automatically (design limitation)
        // getVotingPower(delegate) = balanceOf(delegate) + delegatedPower[delegate] = 0 + 1000 = 1000
        assertEq(token.delegatedPower(delegate), 1000 ether); // Stale value
        assertEq(token.getVotingPower(delegate), 1000 ether); // Stale delegatedPower (delegate has 0 balance)
        assertEq(token.getVotingPower(user1), 500 ether); // user1's balance updated
    }

    function testReceiveTokensAfterDelegation_StaleDelegatedPower() public {
        // The contract does NOT auto-update delegatedPower on token transfers
        // getVotingPower(account) = balanceOf(account) + delegatedPower[account]
        // For delegate: balanceOf(delegate) = 0, so getVotingPower returns stale delegatedPower
        vm.prank(user1);
        token.delegateVote(delegate);
        assertEq(token.delegatedPower(delegate), 1000 ether);

        // Receive more tokens
        vm.prank(admin);
        token.transfer(user1, 500 ether);

        // delegatedPower does NOT update automatically (design limitation)
        // getVotingPower(delegate) = balanceOf(delegate) + delegatedPower[delegate] = 0 + 1000 = 1000
        assertEq(token.delegatedPower(delegate), 1000 ether); // Stale value
        assertEq(token.getVotingPower(delegate), 1000 ether); // Stale delegatedPower (delegate has 0 balance)
    }
}

// Malicious contract for phishing attack simulation
contract PhishingContract {
    GovernanceToken public token;

    constructor(address _token) {
        token = GovernanceToken(_token);
    }

    // This function tricks the user into delegating to attacker
    // With tx.origin bug: tx.origin = user, so delegation goes to attacker (stealing user's power)
    // With fix: msg.sender = this contract, so delegation applies to this contract's tokens (0)
    function phishDelegate(address attacker) external {
        token.delegateVote(attacker);
    }

    // This function tricks the user into revoking their delegation
    function phishRevoke() external {
        token.revokeDelegate();
    }

    // This function tricks the admin into calling snapshot
    function phishSnapshot() external {
        token.snapshot();
    }
}
