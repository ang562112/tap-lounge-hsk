// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

interface IStrategyStudio {
    function reportQuote(address owner, uint64 version, uint64 price, int32 hourChangeBps, uint64 observedAt)
        external returns (uint64 quoteId);

    function evaluate(address owner, uint64 version, uint64 quoteId, uint64 requested)
        external returns (uint8 decision, uint64 amount);
}

contract HskDemoQuoteReporter {
    IStrategyStudio private studio;
    address private executor;

    constructor(IStrategyStudio studio_) {
        studio = studio_;
        executor = msg.sender;
    }

    error Unauthorized();

    function report(address owner, uint64 version) external returns (uint64) {
        if (msg.sender != executor) revert Unauthorized();
        // Fixed demo quote: 0.10 USDT per WHSK, with no one-hour price move.
        return studio.reportQuote(owner, version, 100_000, 0, uint64(block.timestamp));
    }
}

/// @notice Runs one owner-signed demo order against the approved HSK Strategy Studio policy.
contract HskWalletExecutor {
    IStrategyStudio public studio;
    HskDemoQuoteReporter public reporter;
    mapping(address => mapping(bytes32 => bool)) public handled;

    error InvalidOrder();
    error ExpiredOrder();
    error AlreadyHandled();
    error WrongSide(uint8 decision);

    event OrderRecorded(address indexed owner, bytes32 indexed orderId, uint64 indexed version,
        uint8 side, uint8 decision, uint64 requested, uint64 amount);

    constructor(IStrategyStudio studio_) {
        if (address(studio_).code.length == 0) revert InvalidOrder();
        studio = studio_;
        reporter = new HskDemoQuoteReporter(studio_);
    }

    function order(uint64 version, bytes32 orderId, uint8 side, uint64 amount, uint64 deadline) external {
        if (orderId == bytes32(0) || side > 1 || amount < 10_000) revert InvalidOrder();
        if (block.timestamp > deadline) revert ExpiredOrder();
        if (handled[msg.sender][orderId]) revert AlreadyHandled();
        handled[msg.sender][orderId] = true;

        uint64 quoteId = reporter.report(msg.sender, version);
        (uint8 decision, uint64 executed) = studio.evaluate(msg.sender, version, quoteId, amount);
        // Revert all state, including the quote, if the policy wants the other side.
        if (decision < 2 && decision != side) revert WrongSide(decision);
        emit OrderRecorded(msg.sender, orderId, version, side, decision, amount, executed);
    }
}
