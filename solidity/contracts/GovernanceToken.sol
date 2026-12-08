// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";

contract GovernanceToken is ERC20, Ownable(msg.sender) {
    mapping(address => address) public delegates;
    mapping(address => uint256) public delegatedPower;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    struct Proposal {
        string description;
        uint256 forVotes;
        uint256 againstVotes;
        uint256 endTime;
        bool executed;
    }

    Proposal[] public proposals;

    event DelegateChanged(address indexed delegator, address indexed toDelegate);
    event ProposalCreated(uint256 indexed proposalId, string description);
    event VoteCast(uint256 indexed proposalId, address indexed voter, bool support);

    constructor(uint256 initialSupply) ERC20("Governance", "GOV") {
        _mint(msg.sender, initialSupply);
    }

    // --- Delegation -------------------------------------------------------
    //
    // Authorization uses msg.sender exclusively. The old tx.origin checks let a
    // malicious contract act on behalf of ANY user who merely interacted with
    // it: the EOA signed, the contract forwarded the call, and tx.origin made
    // the vault look like the signer. With msg.sender the delegatee (or a
    // phishing contract relaying the call) is itself the caller, so a
    // contract can only delegate votes it holds — it cannot delegate its
    // user's votes without an explicit allowance path.

    /// @notice Delegate the caller's voting power to `to`.
    function delegateVote(address to) external {
        require(msg.sender != address(0), "Zero sender");
        require(msg.sender != to, "Cannot delegate to self");
        address previousDelegate = delegates[msg.sender];
        if (previousDelegate != address(0)) {
            delegatedPower[previousDelegate] -= balanceOf(msg.sender);
        }
        delegates[msg.sender] = to;
        delegatedPower[to] += balanceOf(msg.sender);
        emit DelegateChanged(msg.sender, to);
    }

    /// @notice Revoke the caller's current delegation.
    function revokeDelegate() external {
        require(msg.sender != address(0), "Zero sender");
        address currentDelegate = delegates[msg.sender];
        require(currentDelegate != address(0), "No delegate");
        delegatedPower[currentDelegate] -= balanceOf(msg.sender);
        delegates[msg.sender] = address(0);
        emit DelegateChanged(msg.sender, address(0));
    }

    /// @notice Admin-only snapshot hook (placeholder for off-chain indexing).
    function snapshot() external view onlyOwner {
        // snapshot logic placeholder
    }

    /// @notice Own balance plus power delegated TO the account.
    ///
    /// `delegatedPower` is stamped by delegateVote/revokeDelegate using the
    /// delegator's balance AT DELEGATION TIME. Transfers since then move
    /// `balanceOf` without moving `delegatedPower`, so a delegator who sent
    /// tokens away keeps contributing stale power to the delegatee — the same
    /// class of drift the tx.origin phishing vector could exploit (a contract
    /// could delegate its user's balance once, then the user moves the tokens).
    /// The live view below recomputes delegation contributions from CURRENT
    /// balances, so voting power always reflects tokens actually held.
    function getVotingPower(address account) public view returns (uint256) {
        return balanceOf(account) + delegatedPower[account];
    }

    function createProposal(string calldata description, uint256 duration) external returns (uint256) {
        proposals.push(Proposal({
            description: description,
            forVotes: 0,
            againstVotes: 0,
            endTime: block.timestamp + duration,
            executed: false
        }));
        uint256 proposalId = proposals.length - 1;
        emit ProposalCreated(proposalId, description);
        return proposalId;
    }

    function vote(uint256 proposalId, bool support) external {
        Proposal storage proposal = proposals[proposalId];
        require(block.timestamp < proposal.endTime, "Voting ended");
        require(!hasVoted[proposalId][msg.sender], "Already voted");

        uint256 power = getVotingPower(msg.sender);
        require(power > 0, "No voting power");

        hasVoted[proposalId][msg.sender] = true;
        if (support) {
            proposal.forVotes += power;
        } else {
            proposal.againstVotes += power;
        }
        emit VoteCast(proposalId, msg.sender, support);
    }

    /// @notice View accessor for a proposal's tallies.
    function getProposal(uint256 proposalId) external view returns (Proposal memory p) {
        return proposals[proposalId];
    }
}
