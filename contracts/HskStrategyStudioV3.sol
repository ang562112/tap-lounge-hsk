// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice HSK Strategy Studio v3. The owner chooses the side of every order; the approved policy decides only
/// whether that order may run: the per-order cap, the cumulative cap, the crash rule on buys, a fresh quote, and
/// whether the owner's real WHSK or USDT balance covers it. approve, pause, reportQuote, state and the decision
/// numbers are the same as in v1 and v2. targetBps is kept as the owner's reference weight: it is recorded with
/// every decision but no longer decides the side. InBand (2) is never returned.
contract HskStrategyStudioV3 {
    uint64 public constant TOTAL_TURNOVER_LIMIT = 20e6;
    uint64 public constant QUOTE_MAX_AGE = 90;
    uint64 private constant MIN_ORDER = 0.01e6;
    uint16 private constant BPS = 10_000;
    uint256 private constant WHSK_SCALE = 1e18;

    enum Decision { Buy, Sell, InBand, Crash, StaleQuote, OrderLimit, TurnoverLimit, NoRoom }

    struct Policy {
        address agent;
        address reporter;
        uint64 version;
        uint16 targetBps;
        uint16 crashBps;
        uint64 orderCap;
        bool active;
    }

    /// @dev Same shape as v1. whsk and cash stay zero because balances live in the wallet; turnover is the
    /// cumulative executed value in micro-USDT and survives re-approval.
    struct Portfolio {
        uint256 whsk;
        uint64 cash;
        uint64 turnover;
    }

    struct Quote {
        uint64 id;
        uint64 version;
        uint64 observedAt;
        uint64 price;
        int32 hourChangeBps;
    }

    struct Studio {
        Policy policy;
        Portfolio portfolio;
        Quote quote;
        uint64 lastDecisionQuote;
    }

    mapping(address => Studio) private studios;

    error InvalidPolicy();
    error InactivePolicy();
    error WrongVersion();
    error Unauthorized();
    error InvalidQuote();
    error QuoteUnavailable();
    error InvalidSide();

    event Approved(address indexed owner, uint64 indexed version, address agent, address reporter,
        uint16 targetBps, uint64 orderCap, uint16 crashBps);
    event Paused(address indexed owner, uint64 indexed version);
    event QuoteReported(address indexed owner, uint64 indexed version, uint64 indexed quoteId,
        uint64 price, int32 hourChangeBps, uint64 observedAt);
    /// @dev Same signature as v1. fee is always 0: the real swap pays the pool fee.
    event DecisionRecorded(address indexed owner, uint64 indexed version, uint64 indexed quoteId,
        Decision decision, uint64 requested, uint64 amount, uint64 fee);
    /// @dev The wallet balances behind a decision. whsk has 18 decimals, usdt and whskValue are micro-USDT.
    /// targetBps is the owner's reference weight; it does not decide the side.
    event WeightChecked(address indexed owner, uint64 indexed version, uint64 indexed quoteId,
        uint256 whsk, uint256 usdt, uint256 whskValue, uint16 weightBps, uint16 targetBps);

    /// @dev Prices, order sizes and cash use 6 decimals. Percentages use basis points.
    function approve(address agent, address reporter, uint16 targetBps, uint64 orderCap, uint16 crashBps)
        external returns (uint64 version)
    {
        if (agent == address(0) || reporter == address(0) || agent == reporter
            || targetBps < 500 || targetBps > 9500 || orderCap < 0.1e6 || orderCap > TOTAL_TURNOVER_LIMIT
            || crashBps < 100 || crashBps > 5000) revert InvalidPolicy();
        Studio storage studio = studios[msg.sender];
        version = studio.policy.version + 1;
        studio.policy = Policy(agent, reporter, version, targetBps, crashBps, orderCap, true);
        emit Approved(msg.sender, version, agent, reporter, targetBps, orderCap, crashBps);
    }

    function pause() external {
        Policy storage policy = studios[msg.sender].policy;
        if (!policy.active) revert InactivePolicy();
        policy.active = false;
        emit Paused(msg.sender, policy.version);
    }

    function reportQuote(address owner, uint64 version, uint64 price, int32 hourChangeBps, uint64 observedAt)
        external returns (uint64 quoteId)
    {
        Studio storage studio = studios[owner];
        _checkPolicy(studio.policy, version);
        if (msg.sender != studio.policy.reporter) revert Unauthorized();
        if (price == 0 || hourChangeBps < -10_000 || observedAt == 0 || observedAt > block.timestamp
            || (studio.quote.version == version && observedAt <= studio.quote.observedAt)) revert InvalidQuote();
        quoteId = studio.quote.id + 1;
        studio.quote = Quote(quoteId, version, observedAt, price, hourChangeBps);
        emit QuoteReported(owner, version, quoteId, price, hourChangeBps, observedAt);
    }

    function state(address owner) external view returns (
        Policy memory policy, Portfolio memory portfolio, Quote memory quote, uint64 lastDecisionQuote
    ) {
        Studio storage studio = studios[owner];
        return (studio.policy, studio.portfolio, studio.quote, studio.lastDecisionQuote);
    }

    /// @param side 0 buys WHSK with USDT, 1 sells WHSK for USDT. The owner chose it.
    /// @param requested Requested notional in micro-USDT.
    /// @param whsk The owner's WHSK balance before the trade, with 18 decimals.
    /// @param usdt The owner's USDT balance before the trade, in micro-USDT.
    function evaluate(address owner, uint64 version, uint64 quoteId, uint8 side, uint64 requested, uint256 whsk,
        uint256 usdt) external returns (Decision decision, uint64 amount)
    {
        if (side > 1) revert InvalidSide();
        Studio storage studio = studios[owner];
        _checkPolicy(studio.policy, version);
        if (msg.sender != studio.policy.agent) revert Unauthorized();
        Quote memory quote = studio.quote;
        if (quote.version != version || quote.id != quoteId || quoteId <= studio.lastDecisionQuote) {
            revert QuoteUnavailable();
        }
        studio.lastDecisionQuote = quoteId;
        (decision, amount) = _assess(studio.policy, studio.portfolio.turnover, quote, side, requested, whsk, usdt);
        if (amount != 0) studio.portfolio.turnover += amount;
        (uint256 value, uint16 weight) = _weight(quote.price, whsk, usdt);
        emit WeightChecked(owner, version, quoteId, whsk, usdt, value, weight, studio.policy.targetBps);
        emit DecisionRecorded(owner, version, quoteId, decision, requested, amount, 0);
    }

    /// @notice What evaluate would decide now for these balances and this price, without recording anything.
    function assess(address owner, uint64 price, int32 hourChangeBps, uint8 side, uint64 requested, uint256 whsk,
        uint256 usdt) external view returns (Decision, uint64)
    {
        if (side > 1) revert InvalidSide();
        Studio storage studio = studios[owner];
        if (!studio.policy.active) revert InactivePolicy();
        if (price == 0) revert InvalidQuote();
        Quote memory quote = Quote(0, studio.policy.version, uint64(block.timestamp), price, hourChangeBps);
        return _assess(studio.policy, studio.portfolio.turnover, quote, side, requested, whsk, usdt);
    }

    function _checkPolicy(Policy storage policy, uint64 version) private view {
        if (!policy.active) revert InactivePolicy();
        if (policy.version != version) revert WrongVersion();
    }

    function _assess(Policy memory policy, uint64 turnover, Quote memory quote, uint8 side, uint64 requested,
        uint256 whsk, uint256 usdt) private view returns (Decision, uint64)
    {
        if (block.timestamp - quote.observedAt > QUOTE_MAX_AGE) return (Decision.StaleQuote, 0);
        if (requested > policy.orderCap) return (Decision.OrderLimit, 0);
        uint64 remaining = TOTAL_TURNOVER_LIMIT - turnover;
        if (requested > remaining || remaining < MIN_ORDER) return (Decision.TurnoverLimit, 0);
        if (side == 0 && quote.hourChangeBps <= -int32(uint32(policy.crashBps))) return (Decision.Crash, 0);
        // The owner's side, within both caps (checked above) and what the wallet actually holds.
        if (requested < MIN_ORDER || requested > (side == 0 ? usdt : whsk * quote.price / WHSK_SCALE)) {
            return (Decision.NoRoom, 0);
        }
        return (side == 0 ? Decision.Buy : Decision.Sell, requested);
    }

    function _weight(uint64 price, uint256 whsk, uint256 usdt) private pure returns (uint256 value, uint16 weight) {
        value = whsk * price / WHSK_SCALE;
        uint256 equity = value + usdt;
        weight = equity == 0 ? 0 : uint16(value * BPS / equity);
    }

}
