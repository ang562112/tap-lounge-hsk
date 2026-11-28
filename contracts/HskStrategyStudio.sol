// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice Testnet strategy validation with internally simulated WHSK and USDT balances.
contract HskStrategyStudio {
    uint64 public constant TOTAL_TURNOVER_LIMIT = 20e6;
    uint64 public constant QUOTE_MAX_AGE = 90;
    uint64 private constant MIN_ORDER = 0.01e6;
    uint16 private constant BAND_BPS = 500;
    uint16 private constant FEE_BPS = 30;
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

    event Approved(address indexed owner, uint64 indexed version, address agent, address reporter,
        uint16 targetBps, uint64 orderCap, uint16 crashBps);
    event Paused(address indexed owner, uint64 indexed version);
    event QuoteReported(address indexed owner, uint64 indexed version, uint64 indexed quoteId,
        uint64 price, int32 hourChangeBps, uint64 observedAt);
    event DecisionRecorded(address indexed owner, uint64 indexed version, uint64 indexed quoteId,
        Decision decision, uint64 requested, uint64 amount, uint64 fee);

    /// @dev Prices, order sizes and cash use 6 decimals. Percentages use basis points.
    function approve(address agent, address reporter, uint16 targetBps, uint64 orderCap, uint16 crashBps)
        external returns (uint64 version)
    {
        if (agent == address(0) || reporter == address(0) || agent == reporter
            || targetBps < 500 || targetBps > 9500 || orderCap < 0.1e6 || orderCap > TOTAL_TURNOVER_LIMIT
            || crashBps < 100 || crashBps > 5000) revert InvalidPolicy();
        Studio storage studio = studios[msg.sender];
        if (studio.policy.version == 0) studio.portfolio = Portfolio(380e18, 62e6, 0);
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

    /// @param requested Requested notional in micro-USDT. Zero calculates an amount from the approved policy.
    function evaluate(address owner, uint64 version, uint64 quoteId, uint64 requested)
        external returns (Decision decision, uint64 amount)
    {
        Studio storage studio = studios[owner];
        _checkPolicy(studio.policy, version);
        if (msg.sender != studio.policy.agent) revert Unauthorized();
        Quote memory quote = studio.quote;
        if (quote.version != version || quote.id != quoteId || quoteId <= studio.lastDecisionQuote) {
            revert QuoteUnavailable();
        }
        studio.lastDecisionQuote = quoteId;
        (decision, amount) = _assess(studio.policy, studio.portfolio, quote, requested);
        uint64 fee;
        if (amount != 0) {
            fee = uint64(uint256(amount) * FEE_BPS / BPS);
            _apply(studio.portfolio, quote.price, decision, amount, fee);
        }
        emit DecisionRecorded(owner, version, quoteId, decision, requested, amount, fee);
    }

    function _checkPolicy(Policy storage policy, uint64 version) private view {
        if (!policy.active) revert InactivePolicy();
        if (policy.version != version) revert WrongVersion();
    }

    function _assess(Policy memory policy, Portfolio memory portfolio, Quote memory quote, uint64 requested)
        private view returns (Decision, uint64)
    {
        if (block.timestamp - quote.observedAt > QUOTE_MAX_AGE) return (Decision.StaleQuote, 0);
        if (requested > policy.orderCap) return (Decision.OrderLimit, 0);
        uint64 remaining = TOTAL_TURNOVER_LIMIT - portfolio.turnover;
        if (requested > remaining || remaining < MIN_ORDER) return (Decision.TurnoverLimit, 0);

        uint256 position = portfolio.whsk * quote.price / WHSK_SCALE;
        uint256 equity = position + portfolio.cash;
        uint256 weighted = position * BPS;
        if (weighted >= (policy.targetBps - BAND_BPS) * equity
            && weighted <= (policy.targetBps + BAND_BPS) * equity) return (Decision.InBand, 0);
        uint256 target = uint256(policy.targetBps) * equity / BPS;
        bool buy = target > position;
        if (buy && quote.hourChangeBps <= -int32(uint32(policy.crashBps))) return (Decision.Crash, 0);

        uint256 available = buy ? _min(target - position, portfolio.cash) : position - target;
        available = _min(_min(available, remaining), policy.orderCap);
        if (available < MIN_ORDER || (requested != 0 && (requested < MIN_ORDER || requested > available))) {
            return (Decision.NoRoom, 0);
        }
        return (buy ? Decision.Buy : Decision.Sell, requested == 0 ? uint64(available) : requested);
    }

    function _apply(Portfolio storage portfolio, uint64 price, Decision decision, uint64 amount, uint64 fee)
        private
    {
        if (decision == Decision.Buy) {
            portfolio.whsk += uint256(amount - fee) * WHSK_SCALE / price;
            portfolio.cash -= amount;
        } else {
            portfolio.whsk -= (uint256(amount) * WHSK_SCALE + price - 1) / price;
            portfolio.cash += amount - fee;
        }
        portfolio.turnover += amount;
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
