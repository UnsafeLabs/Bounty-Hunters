// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface AggregatorV3Interface {
    function latestRoundData() external view returns (
        uint80 roundId,
        int256 answer,
        uint256 startedAt,
        uint256 updatedAt,
        uint80 answeredInRound
    );
    function decimals() external view returns (uint8);
}

contract PriceOracle {
    AggregatorV3Interface public primaryFeed;
    AggregatorV3Interface public secondaryFeed;
    address public owner;
    uint256 public MAX_STALENESS = 3600;

    event PriceQueried(int256 price, uint256 timestamp);
    event SecondaryFeedUpdated(AggregatorV3Interface indexed feed);
    event StalePrice(address indexed staleFeed, uint256 lastUpdatedAt, uint256 maxStaleness);

    constructor(address _primaryFeed, address _secondaryFeed) {
        primaryFeed = AggregatorV3Interface(_primaryFeed);
        secondaryFeed = AggregatorV3Interface(_secondaryFeed);
        owner = msg.sender;
    }

    /// @notice Latest validated price. Queries the primary feed; if its data is
    ///         stale (updatedAt older than MAX_STALENESS) falls back to the
    ///         secondary feed and emits StalePrice with the primary's last
    ///         update timestamp. Reverts when a feed returns a non-positive
    ///         price or an incomplete round; reverts when BOTH feeds are stale.
    function getLatestPrice() external returns (int256) {
        (int256 price, uint256 updatedAt) = _readValidated(primaryFeed);
        if (block.timestamp - updatedAt < MAX_STALENESS) {
            emit PriceQueried(price, updatedAt);
            return price;
        }

        // Primary is stale — try the fallback.
        emit StalePrice(address(primaryFeed), updatedAt, MAX_STALENESS);
        (int256 fallbackPrice, uint256 fallbackUpdatedAt) = _readValidated(secondaryFeed);
        require(
            block.timestamp - fallbackUpdatedAt < MAX_STALENESS,
            "Both oracles stale"
        );
        emit PriceQueried(fallbackPrice, fallbackUpdatedAt);
        return fallbackPrice;
    }

    /// @dev View-only variant for off-chain consumers (no fallback event).
    function getLatestPriceView() external view returns (int256) {
        (int256 price, uint256 updatedAt) = _readValidated(primaryFeed);
        if (block.timestamp - updatedAt < MAX_STALENESS) return price;
        (int256 fallbackPrice, uint256 fallbackUpdatedAt) = _readValidated(secondaryFeed);
        require(block.timestamp - fallbackUpdatedAt < MAX_STALENESS, "Both oracles stale");
        return fallbackPrice;
    }

    function _readValidated(AggregatorV3Interface feed)
        internal
        view
        returns (int256 price, uint256 updatedAt)
    {
        (uint80 roundId, int256 answer, , uint256 at, uint80 answeredInRound) = feed.latestRoundData();
        require(answeredInRound >= roundId, "Incomplete round");
        require(answer > 0, "Invalid price");
        return (answer, at);
    }

    function setSecondaryFeed(address _secondaryFeed) external {
        require(msg.sender == owner, "Not owner");
        secondaryFeed = AggregatorV3Interface(_secondaryFeed);
        emit SecondaryFeedUpdated(secondaryFeed);
    }

    function getDecimals() external view returns (uint8) {
        return primaryFeed.decimals();
    }

    function setMaxStaleness(uint256 _maxStaleness) external {
        require(msg.sender == owner, "Not owner");
        MAX_STALENESS = _maxStaleness;
    }
}
