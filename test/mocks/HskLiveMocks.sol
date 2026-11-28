// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @dev Test doubles for the live quote reporter and the swap path. Not deployed anywhere.
contract MockToken {
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        _spend(from, amount);
        _move(from, to, amount);
        return true;
    }

    function _spend(address from, uint256 amount) internal {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/// @dev USDT-style token: transfer, transferFrom and approve return nothing, and approve requires the
/// allowance to be zero before setting a new non-zero value.
contract MockQuietToken {
    uint8 public decimals;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "approve from zero");
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        _move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        allowance[from][msg.sender] = allowed - amount;
        _move(from, to, amount);
    }

    function _move(address from, address to, uint256 amount) internal {
        require(balanceOf[from] >= amount, "balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

contract MockPool {
    address public token0;
    address public token1;
    uint160 private sqrtPriceX96;
    int24 private tick;
    int56 private pastCumulative;
    int56 private nowCumulative;
    bool private observeReverts;

    constructor(address token0_, address token1_) {
        token0 = token0_;
        token1 = token1_;
    }

    function setSlot0(uint160 sqrtPriceX96_, int24 tick_) external {
        sqrtPriceX96 = sqrtPriceX96_;
        tick = tick_;
    }

    /// @dev Sets the cumulatives so the mean tick over the last hour is exactly meanTick.
    function setMeanTick(int24 meanTick, bool reverts) external {
        pastCumulative = 0;
        nowCumulative = int56(meanTick) * 3600;
        observeReverts = reverts;
    }

    function setCumulatives(int56 past, int56 current) external {
        pastCumulative = past;
        nowCumulative = current;
        observeReverts = false;
    }

    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (sqrtPriceX96, tick, 0, 1, 1, 0, true);
    }

    function observe(uint32[] calldata secondsAgos) external view returns (int56[] memory cumulatives, uint160[] memory liquidity) {
        require(!observeReverts, "OLD");
        require(secondsAgos.length == 2 && secondsAgos[0] == 3600 && secondsAgos[1] == 0, "window");
        cumulatives = new int56[](2);
        cumulatives[0] = pastCumulative;
        cumulatives[1] = nowCumulative;
        liquidity = new uint160[](2);
    }
}

contract MockAggregator {
    uint8 public decimals;
    int256 private answer;
    uint256 private updatedAt;
    bool private reverts;

    constructor(uint8 decimals_) {
        decimals = decimals_;
    }

    function setRound(int256 answer_, uint256 updatedAt_, bool reverts_) external {
        answer = answer_;
        updatedAt = updatedAt_;
        reverts = reverts_;
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverts, "feed down");
        return (1, answer, updatedAt, updatedAt, 1);
    }
}

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @dev Router and factory in one. Pulls tokenIn like SwapRouter02 and mints tokenOut at a fixed rate.
contract MockRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    enum Mode { Normal, Shortfall, PullLess, Reenter }

    mapping(bytes32 => address) private pools;
    mapping(address => uint256) public rate;
    Mode public mode;
    bytes public reentry;
    uint256 public calls;

    function factory() external view returns (address) {
        return address(this);
    }

    function setPool(address tokenA, address tokenB, uint24 fee, address pool) external {
        pools[_key(tokenA, tokenB, fee)] = pool;
    }

    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address) {
        return pools[_key(tokenA, tokenB, fee)];
    }

    /// @param outPer1e18In Raw output units per 1e18 raw input units.
    function setRate(address tokenIn, uint256 outPer1e18In) external {
        rate[tokenIn] = outPer1e18In;
    }

    function setMode(Mode mode_, bytes calldata reentry_) external {
        mode = mode_;
        reentry = reentry_;
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 amountOut) {
        calls++;
        if (mode == Mode.Reenter) {
            (bool ok, bytes memory result) = msg.sender.call(reentry);
            if (!ok) assembly { revert(add(result, 32), mload(result)) }
        }
        uint256 pull = mode == Mode.PullLess ? p.amountIn - 1 : p.amountIn;
        (bool pulled, bytes memory data) = p.tokenIn.call(
            abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), pull));
        require(pulled && (data.length == 0 || abi.decode(data, (bool))), "STF");
        amountOut = p.amountIn * rate[p.tokenIn] / 1e18;
        if (mode == Mode.Shortfall) amountOut = p.amountOutMinimum - 1;
        else require(amountOut >= p.amountOutMinimum, "Too little received");
        IMintable(p.tokenOut).mint(p.recipient, amountOut);
    }

    function _key(address a, address b, uint24 fee) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encode(a, b, fee)) : keccak256(abi.encode(b, a, fee));
    }
}
