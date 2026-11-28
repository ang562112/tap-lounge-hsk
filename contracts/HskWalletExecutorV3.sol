// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {HskLiveQuoteReporter, IAggregatorV3, IErc20Decimals, IHskStrategyStudio, IHskSwapPool} from "./HskLiveQuoteReporter.sol";

interface IErc20 {
    function balanceOf(address account) external view returns (uint256);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

/// @dev HSKSwap SwapRouter02 (Uniswap V3 SwapRouter02). Its exactInputSingle struct has no deadline field.
interface ISwapRouter02 {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function factory() external view returns (address);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256 amountOut);
}

interface IHskSwapFactory {
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address);
}

/// @dev HskStrategyStudioV2: the same policy surface as v1, with evaluation from real wallet balances.
interface IHskStrategyStudioV2 {
    function evaluate(address owner, uint64 version, uint64 quoteId, uint64 requested, uint256 whsk, uint256 usdt)
        external returns (uint8 decision, uint64 amount);

    function assess(address owner, uint64 price, int32 hourChangeBps, uint64 requested, uint256 whsk, uint256 usdt)
        external view returns (uint8 decision, uint64 amount);

    function state(address owner) external view returns (IHskStrategyStudio.Policy memory policy,
        IHskStrategyStudio.Portfolio memory portfolio, IHskStrategyStudio.Quote memory quote, uint64 lastDecisionQuote);
}

/// @notice Runs owner-signed orders against the approved HskStrategyStudioV2 policy, priced from the live
/// HSKSwap WHSK/USDT pool. The policy decides from the owner's real WHSK and USDT balances, read just before
/// the decision. swapOrder() swaps the owner's tokens on HSKSwap when the policy allows it; order() records the
/// decision without moving tokens. Output goes straight to the owner.
contract HskWalletExecutorV3 {
    /// @dev Studio decisions are 0-7 (Buy, Sell, InBand, Crash, StaleQuote, OrderLimit, TurnoverLimit, NoRoom).
    uint8 public constant PRICE_GUARD = 8;
    /// @dev The reporter reads the pool TWAP and the oracle inside try/catch. Starting with less gas could make
    /// those reads fail and fall back silently, and wallets would then estimate a gas limit too low.
    uint256 public constant MIN_GAS = 300_000;
    uint64 private constant MIN_ORDER = 10_000;
    uint16 private constant BPS = 10_000;

    IHskStrategyStudioV2 public studio;
    HskLiveQuoteReporter public reporter;
    ISwapRouter02 public router;
    address public whsk;
    address public usdt;
    uint24 public fee;
    uint16 public maxSlippageBps;
    uint256 private whskUnit;
    uint256 private usdtPerMicro;
    uint256 private locked = 1;
    mapping(address => mapping(bytes32 => bool)) public handled;

    error InvalidConfig();
    error InvalidOrder();
    error ExpiredOrder();
    error AlreadyHandled();
    error WrongSide(uint8 decision);
    error InactivePolicy();
    error WrongVersion();
    error Unauthorized();
    error Reentrancy();
    error TokenCallFailed(address token);
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error LeftoverBalance(address token);
    error InsufficientGas();

    /// @dev Same signature as HskWalletExecutor, so existing receipt readers keep working. For swapOrder,
    /// requested and amount are the order's USDT value in micro-USDT.
    event OrderRecorded(address indexed owner, bytes32 indexed orderId, uint64 indexed version,
        uint8 side, uint8 decision, uint64 requested, uint64 amount);
    /// @dev The price evidence behind the order. quoteId is 0 when the guard held the order.
    event LivePriceChecked(address indexed owner, bytes32 indexed orderId, uint64 indexed quoteId,
        uint64 dexPrice, int32 hourChangeBps, bool twapAvailable, int24 spotTick, int24 twapTick,
        uint64 oraclePrice, uint64 oracleUpdatedAt, uint32 deviationBps, HskLiveQuoteReporter.Guard guard);
    /// @dev A swapOrder that traded. Its decision equals side (0 Buy, 1 Sell) and is also in OrderRecorded.
    event SwapExecuted(address indexed owner, bytes32 indexed orderId, uint8 side, address tokenIn, address tokenOut,
        uint256 amountIn, uint256 amountOut, uint256 minOut, uint64 dexPrice);
    /// @dev The policy or the price guard stopped a swapOrder. No tokens moved.
    event SwapBlocked(address indexed owner, bytes32 indexed orderId, uint8 side, address tokenIn, uint256 amountIn,
        uint8 decision);

    modifier nonReentrant() {
        if (locked != 1) revert Reentrancy();
        locked = 2;
        _;
        locked = 1;
    }

    /// @param pool The HSKSwap WHSK/USDT pool. It must be the router factory's pool for (whsk, usdt, fee).
    /// @param oracle APRO HSK/USD feed, or address(0) to turn the deviation guard off.
    /// @param maxSlippageBps_ Output floor below the spot quote; the 0.3% pool fee counts against it.
    constructor(
        IHskStrategyStudioV2 studio_, IHskSwapPool pool, ISwapRouter02 router_, address whsk_, address usdt_, uint24 fee_,
        IAggregatorV3 oracle, uint16 maxDeviationBps, uint32 maxOracleAge, uint16 maxSlippageBps_
    ) {
        if (address(studio_).code.length == 0 || address(router_).code.length == 0
            || maxSlippageBps_ < 50 || maxSlippageBps_ > 2000) revert InvalidConfig();
        if (IHskSwapFactory(router_.factory()).getPool(whsk_, usdt_, fee_) != address(pool)) revert InvalidConfig();
        reporter = new HskLiveQuoteReporter(
            IHskStrategyStudio(address(studio_)), pool, whsk_, usdt_, oracle, maxDeviationBps, maxOracleAge);
        _setTokens(whsk_, usdt_);
        studio = studio_;
        router = router_;
        fee = fee_;
        maxSlippageBps = maxSlippageBps_;
    }

    /// @notice Records the policy decision for an order of this value against the owner's real balances,
    /// counting it toward the caps, without moving tokens.
    /// @param amount Order value in micro-USDT.
    function order(uint64 version, bytes32 orderId, uint8 side, uint64 amount, uint64 deadline) external nonReentrant {
        _claim(orderId, side, deadline);
        if (amount < MIN_ORDER) revert InvalidOrder();
        (uint64 quoteId, HskLiveQuoteReporter.LiveQuote memory quote) = reporter.report(msg.sender, version);
        (uint8 decision, uint64 executed) = _decide(version, quoteId, side, amount);
        _emitPrice(msg.sender, orderId, quoteId, quote);
        emit OrderRecorded(msg.sender, orderId, version, side, decision, amount, executed);
    }

    /// @notice Real HSKSwap swap. side 0 buys WHSK with amountIn USDT; side 1 sells amountIn WHSK for USDT.
    /// The owner approves this contract for amountIn of the input token first. The studio values the order in
    /// USDT at the pool price and decides from the owner's balances before any token moves.
    /// @param minOut The owner's own output floor; the contract also enforces spot * (1 - maxSlippageBps).
    function swapOrder(uint64 version, bytes32 orderId, uint8 side, uint256 amountIn, uint256 minOut, uint64 deadline)
        external nonReentrant
    {
        _claim(orderId, side, deadline);
        if (amountIn == 0 || amountIn > type(uint128).max) revert InvalidOrder();
        (uint64 quoteId, HskLiveQuoteReporter.LiveQuote memory quote) = reporter.report(msg.sender, version);
        uint256 value = _notional(side, amountIn, quote.dexPrice);
        if (quoteId != 0 && (value < MIN_ORDER || value > type(uint64).max)) revert InvalidOrder();
        uint64 notional = value > type(uint64).max ? type(uint64).max : uint64(value);
        (uint8 decision, uint64 executed) = _decide(version, quoteId, side, notional);
        _emitPrice(msg.sender, orderId, quoteId, quote);
        if (decision == side) {
            _swap(orderId, side, amountIn, minOut, quote.dexPrice);
        } else {
            emit SwapBlocked(msg.sender, orderId, side, side == 0 ? usdt : whsk, amountIn, decision);
        }
        emit OrderRecorded(msg.sender, orderId, version, side, decision, notional, executed);
    }

    /// @notice The live quote the next order would use.
    function previewQuote() external view returns (HskLiveQuoteReporter.LiveQuote memory) {
        return reporter.read();
    }

    /// @notice What the policy would decide now for this owner and order, from the live quote and the owner's
    /// current balances. Returns PRICE_GUARD when the price guard would hold the order.
    function previewDecision(address owner, uint8 side, uint256 amountIn)
        external view returns (uint8 decision, uint64 notional, uint64 amount, HskLiveQuoteReporter.LiveQuote memory quote)
    {
        if (side > 1 || amountIn > type(uint128).max) revert InvalidOrder();
        quote = reporter.read();
        if (reporter.holds(quote.guard)) return (PRICE_GUARD, 0, 0, quote);
        uint256 value = _notional(side, amountIn, quote.dexPrice);
        notional = value > type(uint64).max ? type(uint64).max : uint64(value);
        (uint256 whskHeld, uint256 usdtHeld) = _balances(owner);
        (decision, amount) = studio.assess(owner, quote.dexPrice, quote.hourChangeBps, notional, whskHeld, usdtHeld);
    }

    /// @notice The USDT value the studio would check (micro-USDT) and the output floor swapOrder would enforce
    /// with minOut = 0, at the current pool price.
    function previewSwap(uint8 side, uint256 amountIn)
        external view returns (uint256 notional, uint256 floorOut, HskLiveQuoteReporter.LiveQuote memory quote)
    {
        if (side > 1 || amountIn > type(uint128).max) revert InvalidOrder();
        quote = reporter.read();
        if (reporter.holds(quote.guard)) return (0, 0, quote);
        notional = _notional(side, amountIn, quote.dexPrice);
        floorOut = _floorOut(side, amountIn, quote.dexPrice);
    }

    function _claim(bytes32 orderId, uint8 side, uint64 deadline) private {
        if (gasleft() < MIN_GAS) revert InsufficientGas();
        if (orderId == bytes32(0) || side > 1) revert InvalidOrder();
        if (block.timestamp > deadline) revert ExpiredOrder();
        if (handled[msg.sender][orderId]) revert AlreadyHandled();
        handled[msg.sender][orderId] = true;
    }

    function _decide(uint64 version, uint64 quoteId, uint8 side, uint64 amount) private returns (uint8, uint64) {
        if (quoteId == 0) {
            _requirePolicy(msg.sender, version);
            return (PRICE_GUARD, 0);
        }
        (uint256 whskHeld, uint256 usdtHeld) = _balances(msg.sender);
        (uint8 decision, uint64 executed) = studio.evaluate(msg.sender, version, quoteId, amount, whskHeld, usdtHeld);
        // Revert all state, including the quote, if the policy wants the other side.
        if (decision < 2 && decision != side) revert WrongSide(decision);
        return (decision, executed);
    }

    /// @dev A held order never reaches the studio, so check the policy here with the studio's own errors.
    function _requirePolicy(address owner, uint64 version) private view {
        (IHskStrategyStudio.Policy memory policy,,,) = studio.state(owner);
        if (!policy.active) revert InactivePolicy();
        if (policy.version != version) revert WrongVersion();
        if (policy.agent != address(this) || policy.reporter != address(reporter)) revert Unauthorized();
    }

    function _swap(bytes32 orderId, uint8 side, uint256 amountIn, uint256 minOut, uint64 dexPrice) private {
        (address tokenIn, address tokenOut) = side == 0 ? (usdt, whsk) : (whsk, usdt);
        uint256 limit = _floorOut(side, amountIn, dexPrice);
        if (minOut > limit) limit = minOut;
        uint256 amountOut = _route(tokenIn, tokenOut, amountIn, limit);
        emit SwapExecuted(msg.sender, orderId, side, tokenIn, tokenOut, amountIn, amountOut, limit, dexPrice);
    }

    /// @dev Pulls amountIn from the owner, swaps it on the router with the output sent to the owner, and
    /// leaves this contract with no tokens and no router allowance.
    function _route(address tokenIn, address tokenOut, uint256 amountIn, uint256 limit) private returns (uint256 amountOut) {
        uint256 held = IErc20(tokenIn).balanceOf(address(this));
        _tokenCall(tokenIn, abi.encodeCall(IErc20.transferFrom, (msg.sender, address(this), amountIn)));
        if (IErc20(tokenIn).balanceOf(address(this)) != held + amountIn) revert TokenCallFailed(tokenIn);
        _tokenCall(tokenIn, abi.encodeCall(IErc20.approve, (address(router), amountIn)));
        uint256 before = IErc20(tokenOut).balanceOf(msg.sender);
        router.exactInputSingle(ISwapRouter02.ExactInputSingleParams(tokenIn, tokenOut, fee, msg.sender, amountIn, limit, 0));
        amountOut = IErc20(tokenOut).balanceOf(msg.sender) - before;
        if (amountOut < limit) revert InsufficientOutput(amountOut, limit);
        _tokenCall(tokenIn, abi.encodeCall(IErc20.approve, (address(router), 0)));
        if (IErc20(tokenIn).balanceOf(address(this)) != held) revert LeftoverBalance(tokenIn);
    }

    /// @dev The owner's balances in the studio's units: WHSK with 18 decimals and USDT in micro-USDT.
    function _balances(address owner) private view returns (uint256 whskHeld, uint256 usdtHeld) {
        whskHeld = IErc20(whsk).balanceOf(owner) * 1e18 / whskUnit;
        usdtHeld = IErc20(usdt).balanceOf(owner) / usdtPerMicro;
    }

    /// @dev Order value in micro-USDT. dexPrice is micro-USDT per 1 WHSK.
    function _notional(uint8 side, uint256 amountIn, uint64 dexPrice) private view returns (uint256) {
        return side == 0 ? amountIn / usdtPerMicro : amountIn * dexPrice / whskUnit;
    }

    /// @dev Spot output for amountIn minus maxSlippageBps, in raw units of the output token.
    function _floorOut(uint8 side, uint256 amountIn, uint64 dexPrice) private view returns (uint256) {
        if (dexPrice == 0) return 0;
        uint256 spotOut = side == 0
            ? amountIn * whskUnit / (uint256(dexPrice) * usdtPerMicro)
            : amountIn * dexPrice * usdtPerMicro / whskUnit;
        return spotOut * (BPS - maxSlippageBps) / BPS;
    }

    /// @dev Accepts tokens that return true and tokens that return nothing (USDT style).
    function _tokenCall(address token, bytes memory data) private {
        (bool ok, bytes memory result) = token.call(data);
        if (!ok || (result.length != 0 && (result.length != 32 || !abi.decode(result, (bool))))) {
            revert TokenCallFailed(token);
        }
    }

    function _setTokens(address whsk_, address usdt_) private {
        uint8 usdtDecimals = IErc20Decimals(usdt_).decimals();
        if (usdtDecimals < 6) revert InvalidConfig();
        whsk = whsk_;
        usdt = usdt_;
        whskUnit = 10 ** IErc20Decimals(whsk_).decimals();
        usdtPerMicro = 10 ** (usdtDecimals - 6);
    }

    function _emitPrice(address owner, bytes32 orderId, uint64 quoteId, HskLiveQuoteReporter.LiveQuote memory q)
        private
    {
        emit LivePriceChecked(owner, orderId, quoteId, q.dexPrice, q.hourChangeBps, q.twapAvailable, q.spotTick,
            q.twapTick, q.oraclePrice, q.oracleUpdatedAt, q.deviationBps, q.guard);
    }
}
