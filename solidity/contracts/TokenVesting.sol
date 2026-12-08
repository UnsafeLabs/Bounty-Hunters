// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract TokenVesting {
    IERC20 public token;
    address public beneficiary;
    address public owner;

    uint256 public totalAllocation;
    uint256 public start;
    uint256 public cliff;
    uint256 public duration;
    uint256 public claimed;
    bool public revoked;

    event TokensClaimed(address indexed beneficiary, uint256 amount);
    event VestingRevoked(address indexed beneficiary, uint256 unvested);
    event Revoked(address indexed beneficiary, uint256 unvested, uint256 vestedNow);

    constructor(
        address _token,
        address _beneficiary,
        uint256 _totalAllocation,
        uint256 _start,
        uint256 _cliffDuration,
        uint256 _vestingDuration
    ) {
        token = IERC20(_token);
        beneficiary = _beneficiary;
        owner = msg.sender;
        totalAllocation = _totalAllocation;
        start = _start;
        cliff = _start + _cliffDuration;
        duration = _vestingDuration;
    }

    /// @notice Vested amount at time t, computed as
    ///         `(totalAllocation * elapsed) / duration` with an intermediate
    ///         overflow check: the multiplication is allowed in unchecked
    ///         context and explicitly reverts unless it fits uint256, so a
    ///         1B-token allocation (18 decimals) over a long duration cannot
    ///         silently wrap. Division stays last, so no precision is lost
    ///         versus the divide-then-multiply alternative — the only residual
    ///         truncation is `elapsed % duration` scale (< 1 token unit for
    ///         allocations up to ~2^128) and `vestedAmount` saturates exactly
    ///         at `totalAllocation` at the end of the period.
    function vestedAmount() public view returns (uint256) {
        if (block.timestamp < cliff) return 0;
        if (block.timestamp >= start + duration) return totalAllocation;

        uint256 elapsed = block.timestamp - start;
        uint256 product;
        unchecked {
            product = totalAllocation * elapsed;
            require(elapsed == 0 || product / elapsed == totalAllocation, "Overflow");
        }
        return product / duration;
    }

    function claimable() public view returns (uint256) {
        return vestedAmount() - claimed;
    }

    function claim() external {
        require(msg.sender == beneficiary, "Not beneficiary");
        uint256 amount = claimable();
        require(amount > 0, "Nothing to claim");
        claimed += amount;
        token.transfer(beneficiary, amount);
        emit TokensClaimed(beneficiary, amount);
    }

    /// @notice Revoke the vesting grant.
    ///         Sends the beneficiary everything vested so far (catching up
    ///         anything unclaimed) and the owner `totalAllocation - vested`,
    ///         i.e. only the truly unvested remainder — during the cliff that
    ///         is the full `totalAllocation`.
    function revoke() external {
        require(msg.sender == owner, "Not owner");
        require(!revoked, "Already revoked");
        revoked = true;

        uint256 vested = vestedAmount();
        uint256 unvested = totalAllocation - vested; // vested <= totalAllocation always

        if (vested > claimed) token.transfer(beneficiary, vested - claimed);
        claimed += vested;
        token.transfer(owner, unvested);
        emit VestingRevoked(beneficiary, unvested);
        emit Revoked(beneficiary, unvested, vested);
    }
}
