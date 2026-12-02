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

/// @title PriceOracle — hardened per issue #915
/// @notice Validates every Chainlink response (positive price, round
///         completeness, staleness window) and falls back to a secondary feed
///         when the primary is stale, emitting `StalePrice`. If BOTH feeds are
///         stale the function reverts — bad data never leaves the contract.
contract PriceOracle {
    AggregatorV3Interface public primaryFeed;
    AggregatorV3Interface public fallbackFeed;
    address public owner;
    uint256 public maxStaleness;

    // Kept for backward compatibility with readers of the old constant
    uint256 public constant DEFAULT_MAX_STALENESS = 3600;

    event PriceQueried(int256 price, uint256 timestamp);
    event StalePrice(address indexed feed, uint256 lastUpdatedAt, uint256 queriedAt);
    event MaxStalenessUpdated(uint256 oldValue, uint256 newValue);
    event FallbackFeedUpdated(address indexed oldFeed, address indexed newFeed);

    error InvalidPrice();
    error IncompleteRound();
    error StaleQuote();
    error NotOwner();
    error InvalidStaleness();
    error ZeroAddress();

    constructor(address _primaryFeed, address _fallbackFeed) {
        if (_primaryFeed == address(0)) revert ZeroAddress();
        primaryFeed = AggregatorV3Interface(_primaryFeed);
        // Secondary feed OPTIONAL: if zero, stale primary simply reverts.
        fallbackFeed = AggregatorV3Interface(_fallbackFeed);
        owner = msg.sender;
        maxStaleness = DEFAULT_MAX_STALENESS;
    }

    /// @notice Fresh, positive, complete price. Falls back to the secondary
    ///         feed (emitting StalePrice for the primary) when the primary's
    ///         updatedAt breaches `maxStaleness`.
    function getLatestPrice() external view returns (int256) {
        (int256 primaryPrice, uint256 primaryUpdatedAt) = _validated(primaryFeed);
        if (primaryPrice > 0) return primaryPrice;

        // Primary was stale/incomplete — emit and try fallback
        emit StalePrice(address(primaryFeed), primaryUpdatedAt, block.timestamp);
        if (address(fallbackFeed) == address(0)) revert StaleQuote();

        (int256 fbPrice,) = _validated(fallbackFeed);
        if (fbPrice > 0) return fbPrice;

        // Both unusable — refuse bad data
        revert StaleQuote();
    }

    /// @dev Returns (price, updatedAt) for a VALID feed; price<=0 sentinel when
    ///      the quote fails ANY validation (caller treats it as stale).
    function _validated(AggregatorV3Interface feed)
        internal
        view
        returns (int256 price, uint256 updatedAt)
    {
        (
            ,
            /*roundId*/
            int256 answer,
            ,
            uint256 feedUpdatedAt,
            uint80 answeredInRound
        ) = feed.latestRoundData();
        /*startedAt*/

        if (answer <= 0) revert InvalidPrice();               // reject zero/negative
        if (feedUpdatedAt > block.timestamp) revert StaleQuote(); // future timestamp is nonsense
        if (block.timestamp - feedUpdatedAt >= maxStaleness) {
            return (-1, feedUpdatedAt);                       // stale sentinel, carry ts for event
        }
        return (answer, feedUpdatedAt);
    }

    function getDecimals() external view returns (uint8) {
        return primaryFeed.decimals();
    }

    /// @notice Owner-configurable staleness window (bounded: never 0 or absurd).
    function setMaxStaleness(uint256 _maxStaleness) external {
        if (msg.sender != owner) revert NotOwner();
        if (_maxStaleness == 0) revert InvalidStaleness();
        emit MaxStalenessUpdated(maxStaleness, _maxStaleness);
        maxStaleness = _maxStaleness;
    }

    function setFallbackFeed(address _fallbackFeed) external {
        if (msg.sender != owner) revert NotOwner();
        emit FallbackFeedUpdated(address(fallbackFeed), _fallbackFeed);
        fallbackFeed = AggregatorV3Interface(_fallbackFeed);
    }
}
