// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IHskStrategyStudio {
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

    function reportQuote(address owner, uint64 version, uint64 price, int32 hourChangeBps, uint64 observedAt)
        external returns (uint64 quoteId);

    function evaluate(address owner, uint64 version, uint64 quoteId, uint64 requested)
        external returns (uint8 decision, uint64 amount);

    function state(address owner) external view
        returns (Policy memory policy, Portfolio memory portfolio, Quote memory quote, uint64 lastDecisionQuote);
}

/// @dev Subset of the HSKSwap (Uniswap V3) pool interface. slot0 is declared with its first two
/// fields only, so forks with a different feeProtocol width decode the same way.
interface IHskSwapPool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0() external view returns (uint160 sqrtPriceX96, int24 tick);
    function observe(uint32[] calldata secondsAgos)
        external view returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidityCumulativeX128s);
}

interface IErc20Decimals {
    function decimals() external view returns (uint8);
}

/// @dev Chainlink AggregatorV3 interface, used by the APRO price feeds on HSK Chain.
interface IAggregatorV3 {
    function decimals() external view returns (uint8);
    function latestRoundData() external view
        returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice Reports the live HSKSwap WHSK/USDT price to HSK Strategy Studio for one owner-signed order.
/// Spot comes from slot0, the one-hour move from the pool's own TWAP, and an optional APRO HSK/USD
/// feed acts as a deviation guard. Prices use the studio unit: micro-USDT (6 decimals) per 1 WHSK.
contract HskLiveQuoteReporter {
    /// @dev Passed, Off, OracleStale and OracleUnavailable let the order trade. OracleDeviation and
    /// DexPriceOutOfRange hold it before the studio sees a quote.
    enum Guard { Passed, Off, OracleStale, OracleUnavailable, OracleDeviation, DexPriceOutOfRange }

    struct LiveQuote {
        uint64 dexPrice;
        int32 hourChangeBps;
        bool twapAvailable;
        int24 spotTick;
        int24 twapTick;
        uint64 oraclePrice;
        uint64 oracleUpdatedAt;
        uint32 deviationBps;
        Guard guard;
    }

    uint32 public constant TWAP_WINDOW = 3600;
    uint16 private constant BPS = 10_000;
    int24 private constant MAX_TICK = 887_272;
    uint256 private constant MAX_CHANGE_TICKS = 100_000;
    uint256 private constant RAY = 1e27;
    uint256 private constant TICK_BASE = 1.0001e27;
    uint160 private constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 private constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    IHskStrategyStudio public studio;
    address public executor;
    IHskSwapPool public pool;
    bool public whskIsToken0;
    uint16 public maxDeviationBps;
    uint8 public oracleDecimals;
    IAggregatorV3 public oracle;
    uint32 public maxOracleAge;
    address public whsk;
    address public usdt;
    uint256 public priceScale;

    error InvalidConfig();
    error Unauthorized();
    error PriceOverflow();

    /// @param oracle_ APRO HSK/USD feed, or address(0) to turn the deviation guard off.
    /// @param maxDeviationBps_ Largest allowed |DEX - oracle| / oracle while the oracle is fresh.
    /// @param maxOracleAge_ Oracle rounds older than this are reported as stale and not enforced.
    constructor(
        IHskStrategyStudio studio_, IHskSwapPool pool_, address whsk_, address usdt_,
        IAggregatorV3 oracle_, uint16 maxDeviationBps_, uint32 maxOracleAge_
    ) {
        if (address(studio_).code.length == 0 || address(pool_).code.length == 0 || whsk_.code.length == 0
            || usdt_.code.length == 0 || whsk_ == usdt_ || maxDeviationBps_ == 0 || maxDeviationBps_ > 5000
            || maxOracleAge_ < 60 || maxOracleAge_ > 30 days) revert InvalidConfig();
        address token0 = pool_.token0();
        address token1 = pool_.token1();
        if (!((token0 == whsk_ && token1 == usdt_) || (token0 == usdt_ && token1 == whsk_))) revert InvalidConfig();
        uint8 whskDecimals = IErc20Decimals(whsk_).decimals();
        uint8 usdtDecimals = IErc20Decimals(usdt_).decimals();
        if (whskDecimals > 18 || usdtDecimals > uint256(whskDecimals) + 6) revert InvalidConfig();
        if (address(oracle_) != address(0)) {
            if (address(oracle_).code.length == 0) revert InvalidConfig();
            oracleDecimals = oracle_.decimals();
            if (oracleDecimals > 36) revert InvalidConfig();
        }
        studio = studio_;
        executor = msg.sender;
        pool = pool_;
        whskIsToken0 = token0 == whsk_;
        maxDeviationBps = maxDeviationBps_;
        oracle = oracle_;
        maxOracleAge = maxOracleAge_;
        whsk = whsk_;
        usdt = usdt_;
        priceScale = 10 ** (uint256(whskDecimals) + 6 - usdtDecimals);
    }

    /// @notice Reports the live quote when the guard allows it. Returns quote ID 0 for a held order.
    function report(address owner, uint64 version) external returns (uint64 quoteId, LiveQuote memory quote) {
        if (msg.sender != executor) revert Unauthorized();
        quote = read();
        if (holds(quote.guard)) return (0, quote);
        quoteId = studio.reportQuote(owner, version, quote.dexPrice, quote.hourChangeBps, uint64(block.timestamp));
    }

    /// @notice The quote the next order would use, without reporting it.
    function read() public view returns (LiveQuote memory quote) {
        (uint160 sqrtPriceX96, int24 tick) = pool.slot0();
        quote.spotTick = tick;
        uint256 price = _price(sqrtPriceX96);
        if (price == 0 || price > type(uint64).max) {
            quote.dexPrice = price == 0 ? 0 : type(uint64).max;
            quote.guard = Guard.DexPriceOutOfRange;
            return quote;
        }
        quote.dexPrice = uint64(price);
        (quote.twapAvailable, quote.twapTick, quote.hourChangeBps) = _hourChange(tick);
        (quote.oraclePrice, quote.oracleUpdatedAt, quote.deviationBps, quote.guard) = _checkOracle(quote.dexPrice);
    }

    function holds(Guard guard) public pure returns (bool) {
        return guard == Guard.OracleDeviation || guard == Guard.DexPriceOutOfRange;
    }

    /// @dev micro-USDT per 1 WHSK = raw USDT per raw WHSK * 10^(whskDecimals + 6 - usdtDecimals).
    function _price(uint160 sqrtPriceX96) private view returns (uint256) {
        if (sqrtPriceX96 < MIN_SQRT_RATIO || sqrtPriceX96 > MAX_SQRT_RATIO) return 0;
        uint256 scale = priceScale;
        // ratio = raw token1 per raw token0, as a Q192 (or Q128 for very large prices) fixed-point number.
        if (sqrtPriceX96 <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtPriceX96) * sqrtPriceX96;
            return whskIsToken0 ? _mulDiv(ratioX192, scale, 1 << 192) : _mulDiv(1 << 192, scale, ratioX192);
        }
        uint256 ratioX128 = _mulDiv(sqrtPriceX96, sqrtPriceX96, 1 << 64);
        return whskIsToken0 ? _mulDiv(ratioX128, scale, 1 << 128) : _mulDiv(1 << 128, scale, ratioX128);
    }

    /// @dev Spot tick against the one-hour arithmetic mean tick, as the WHSK price move in bps.
    /// Returns (false, 0, 0) when the pool cannot answer observe(), for example low cardinality.
    function _hourChange(int24 spotTick) private view returns (bool, int24, int32) {
        uint32[] memory secondsAgos = new uint32[](2);
        secondsAgos[0] = TWAP_WINDOW;
        try pool.observe(secondsAgos) returns (int56[] memory cumulatives, uint160[] memory) {
            if (cumulatives.length != 2) return (false, 0, 0);
            int256 delta = int256(cumulatives[1]) - int256(cumulatives[0]);
            int256 meanTick = delta / int256(uint256(TWAP_WINDOW));
            if (delta < 0 && delta % int256(uint256(TWAP_WINDOW)) != 0) meanTick--;
            if (meanTick < -MAX_TICK || meanTick > MAX_TICK) return (false, 0, 0);
            int256 ticks = whskIsToken0 ? int256(spotTick) - meanTick : meanTick - int256(spotTick);
            return (true, int24(meanTick), _changeBps(ticks));
        } catch {
            return (false, 0, 0);
        }
    }

    /// @dev (1.0001^ticks - 1) in bps, rounded toward zero. Moves beyond 100,000 ticks are clamped.
    function _changeBps(int256 ticks) private pure returns (int32) {
        if (ticks == 0) return 0;
        uint256 n = uint256(ticks < 0 ? -ticks : ticks);
        if (n > MAX_CHANGE_TICKS) n = MAX_CHANGE_TICKS;
        uint256 ratio = RAY;
        uint256 base = TICK_BASE;
        while (n != 0) {
            if (n & 1 != 0) ratio = ratio * base / RAY;
            n >>= 1;
            if (n != 0) base = base * base / RAY;
        }
        if (ticks > 0) return int32(int256((ratio - RAY) * BPS / RAY));
        return -int32(int256((RAY - RAY * RAY / ratio) * BPS / RAY));
    }

    function _checkOracle(uint64 dexPrice) private view returns (uint64, uint64, uint32, Guard) {
        IAggregatorV3 feed = oracle;
        if (address(feed) == address(0)) return (0, 0, 0, Guard.Off);
        try feed.latestRoundData() returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80) {
            if (answer <= 0 || uint256(answer) > type(uint128).max || updatedAt == 0 || updatedAt > type(uint64).max) {
                return (0, 0, 0, Guard.OracleUnavailable);
            }
            uint8 decimals = oracleDecimals;
            uint256 price = decimals >= 6
                ? uint256(answer) / 10 ** (decimals - 6) : uint256(answer) * 10 ** (6 - decimals);
            if (price == 0 || price > type(uint64).max) return (0, uint64(updatedAt), 0, Guard.OracleUnavailable);
            uint256 gap = dexPrice > price ? dexPrice - price : price - dexPrice;
            uint256 deviation = gap * BPS / price;
            if (deviation > type(uint32).max) deviation = type(uint32).max;
            Guard guard = updatedAt < block.timestamp && block.timestamp - updatedAt > maxOracleAge
                ? Guard.OracleStale : deviation > maxDeviationBps ? Guard.OracleDeviation : Guard.Passed;
            return (uint64(price), uint64(updatedAt), uint32(deviation), guard);
        } catch {
            return (0, 0, 0, Guard.OracleUnavailable);
        }
    }

    /// @dev floor(a * b / denominator) with a 512-bit intermediate product (Remco Bloemen, MIT).
    function _mulDiv(uint256 a, uint256 b, uint256 denominator) private pure returns (uint256 result) {
        unchecked {
            uint256 prod0;
            uint256 prod1;
            assembly {
                let mm := mulmod(a, b, not(0))
                prod0 := mul(a, b)
                prod1 := sub(sub(mm, prod0), lt(mm, prod0))
            }
            if (prod1 == 0) return prod0 / denominator;
            if (denominator <= prod1) revert PriceOverflow();
            uint256 remainder;
            assembly {
                remainder := mulmod(a, b, denominator)
                prod1 := sub(prod1, gt(remainder, prod0))
                prod0 := sub(prod0, remainder)
            }
            uint256 twos = denominator & (~denominator + 1);
            assembly {
                denominator := div(denominator, twos)
                prod0 := div(prod0, twos)
                twos := add(div(sub(0, twos), twos), 1)
            }
            prod0 |= prod1 * twos;
            uint256 inverse = (3 * denominator) ^ 2;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            inverse *= 2 - denominator * inverse;
            result = prod0 * inverse;
        }
    }
}
