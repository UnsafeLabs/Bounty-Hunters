// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Mock Chainlink aggregator for PriceOracle tests (#915).
contract MockAggregatorV3 {
    uint80 public roundId;
    int256 public answer;
    uint256 public updatedAt;
    uint80 public answeredInRound;
    uint8 private _decimals;

    constructor(int256 _answer, uint8 _dec) {
        roundId = 1;
        answer = _answer;
        updatedAt = block.timestamp;
        answeredInRound = 1;
        _decimals = _dec;
    }

    function set(int256 _answer, uint80 _roundId, uint80 _answeredInRound, uint256 _updatedAt) external {
        answer = _answer;
        roundId = _roundId;
        answeredInRound = _answeredInRound;
        updatedAt = _updatedAt;
    }

    function setUpdatedAt(uint256 _updatedAt) external {
        updatedAt = _updatedAt;
    }

    function latestRoundData()
        external
        view
        returns (uint80, int256, uint256, uint256, uint80)
    {
        return (roundId, answer, updatedAt, updatedAt, answeredInRound);
    }

    function decimals() external view returns (uint8) {
        return _decimals;
    }
}
