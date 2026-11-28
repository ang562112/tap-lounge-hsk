import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPublicClient, createTestClient, createWalletClient, decodeEventLog, defineChain, http, parseAbi, parseEther,
} from 'viem';
import { receiptOf, startAnvil } from '../scripts/anvil-harness.mjs';
import { buildLive, buildTestKit } from '../scripts/live-build.mjs';
import { constructorArgs, decisionNames, guardNames, liveNetworks } from '../scripts/live-config.mjs';

// Deploys v2 on local forks of HSK mainnet and testnet and swaps through the real HSKSwap router, pool, and
// (mainnet) APRO feed. Set HSK_SKIP_FORK=1 to skip. Each test skips itself when its fork cannot start.
const poolAbi = parseAbi(['function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)']);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)']);
const tokenAbi = parseAbi([
  'function deposit() payable', 'function approve(address spender, uint256 amount)',
  'function balanceOf(address account) view returns (uint256)',
]);
// APRO feeds on HSK are EACAggregatorProxy contracts behind a SimpleReadAccessController: any EOA may read them,
// but a contract reads only after APRO calls addAccess(contract). Nothing has been added on mainnet yet.
const accessAbi = parseAbi(['function addAccess(address user)', 'function hasAccess(address user, bytes data) view returns (bool)']);
const proxyAbi = parseAbi(['function accessController() view returns (address)', 'function owner() view returns (address)']);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)',
]);

async function fork(t, network) {
  if (process.env.HSK_SKIP_FORK) { t.skip('HSK_SKIP_FORK is set'); return null; }
  const node = await startAnvil(['--fork-url', network.rpc, '--no-storage-caching', '--timeout', '15000', '--retries', '8'],
    { timeoutMs: 45_000 });
  if (!node) { t.skip(`could not fork ${network.rpc}`); return null; }
  t.after(node.stop);
  const chain = defineChain({
    id: network.chainId, name: `HSK ${network.chainId} fork`, nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
    rpcUrls: { default: { http: [node.url] } },
  });
  const transport = http(node.url, { retryCount: 0, timeout: 60_000 });
  const pub = createPublicClient({ chain, transport, cacheTime: 0 });
  const wallet = createWalletClient({ chain, transport });
  const clock = createTestClient({ mode: 'anvil', chain, transport });
  assert.equal(await pub.getChainId(), network.chainId);

  const [{ artifacts }, { HskStrategyStudio: studioArt }] = await Promise.all([buildLive(), buildTestKit()]);
  const { HskWalletExecutorV2: executorArt, HskLiveQuoteReporter: reporterArt } = artifacts;
  const [deployer, owner] = await wallet.getAddresses();
  assert.equal(await pub.getCode({ address: network.studio }), studioArt.deployedBytecode, 'fork has the verified v1 studio');
  const deployHash = await wallet.deployContract({ account: deployer, abi: executorArt.abi, bytecode: executorArt.bytecode,
    args: constructorArgs(network) });
  const deployed = await receiptOf(pub, deployHash);
  assert.equal(deployed.status, 'success');
  const executor = deployed.contractAddress;
  assert.equal(await pub.getCode({ address: executor }), executorArt.deployedBytecode);
  const reporter = await pub.readContract({ address: executor, abi: executorArt.abi, functionName: 'reporter' });
  assert.equal(await pub.getCode({ address: reporter }), reporterArt.deployedBytecode);

  const abi = [...executorArt.abi, ...studioArt.abi.filter((item) => item.type !== 'error' || !executorArt.abi.some((e) => e.name === item.name))];
  async function send(address, functionName, args, { contractAbi = abi, value } = {}) {
    const { request } = await pub.simulateContract({ account: owner, address, abi: contractAbi, functionName, args, value });
    const receipt = await receiptOf(pub, await wallet.writeContract(request));
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  const events = (receipt) => Object.fromEntries(receipt.logs.flatMap((log) => {
    try { const event = decodeEventLog({ abi, ...log }); return [[event.eventName, event.args]]; } catch { return []; }
  }));
  const balance = (token, who = owner) => pub.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [who] });
  const approvePolicy = async (targetBps) => {
    await send(network.studio, 'approve', [executor, reporter, targetBps, 5_000_000n, 500]);
    return (await pub.readContract({ address: network.studio, abi: studioArt.abi, functionName: 'state', args: [owner] }))[0].version;
  };
  let nonce = 0;
  async function swapOrder(version, side, amountIn, minOut = 0n) {
    await clock.mine({ blocks: 1 });
    const { timestamp } = await pub.getBlock({ blockTag: 'latest' });
    const orderId = `0x${(++nonce).toString(16).padStart(2, '0').repeat(32)}`;
    const tokenIn = side === 0 ? network.usdt : network.whsk;
    const tokenOut = side === 0 ? network.whsk : network.usdt;
    const { result: [quoted] } = await pub.simulateContract({ address: network.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle',
      args: [{ tokenIn, tokenOut, amountIn, fee: network.fee, sqrtPriceLimitX96: 0n }] });
    const before = [await balance(tokenIn), await balance(tokenOut)];
    const receipt = await send(executor, 'swapOrder', [version, orderId, side, amountIn, minOut, timestamp + 120n]);
    const after = [await balance(tokenIn), await balance(tokenOut)];
    for (const token of [network.whsk, network.usdt]) assert.equal(await balance(token, executor), 0n, 'executor keeps nothing');
    return { receipt, quoted, spent: before[0] - after[0], received: after[1] - before[1], ...events(receipt) };
  }
  const preview = () => pub.readContract({ address: executor, abi, functionName: 'previewQuote' });
  return { pub, wallet, owner, executor, reporter, send, balance, approvePolicy, swapOrder, preview };
}

test('mainnet fork: real HSKSwap price, APRO check, and a sell then buy-back through SwapRouter02', { timeout: 240_000 }, async (t) => {
  const mainnet = liveNetworks.mainnet;
  const f = await fork(t, mainnet);
  if (!f) return;
  const { pub, wallet, executor, reporter, send, balance, approvePolicy, swapOrder, preview } = f;

  // Until APRO whitelists the reporter, every order flags the oracle as unavailable and still trades.
  assert.equal(guardNames[(await preview()).guard], 'OracleUnavailable');
  const controller = await pub.readContract({ address: mainnet.oracle, abi: proxyAbi, functionName: 'accessController' });
  const admin = await pub.readContract({ address: controller, abi: proxyAbi, functionName: 'owner' });
  assert.equal(await pub.readContract({ address: controller, abi: accessAbi, functionName: 'hasAccess', args: [reporter, '0x'] }), false);
  // Simulate APRO's whitelisting on the fork only.
  const rpc = (method, params) => pub.request({ method, params });
  await rpc('anvil_impersonateAccount', [admin]);
  await rpc('anvil_setBalance', [admin, '0x56bc75e2d63100000']);
  const hash = await wallet.writeContract({ account: admin, address: controller, abi: accessAbi, functionName: 'addAccess', args: [reporter] });
  assert.equal((await receiptOf(pub, hash)).status, 'success');
  await rpc('anvil_stopImpersonatingAccount', [admin]);
  assert.notEqual(guardNames[(await preview()).guard], 'OracleUnavailable', 'whitelisted reporter reads APRO');

  // The studio's simulated portfolio starts at 380 WHSK / 62 USDT, about 33% WHSK at today's price:
  // a 5% target sells and a 95% target buys.
  let version = await approvePolicy(500);
  const amountIn = parseEther('50');
  await send(mainnet.whsk, 'deposit', [], { contractAbi: tokenAbi, value: amountIn });
  await send(mainnet.whsk, 'approve', [executor, amountIn], { contractAbi: tokenAbi });
  const sell = await swapOrder(version, 1, amountIn);
  const price = sell.LivePriceChecked;

  const [sqrtPriceX96, tick] = await pub.readContract({ address: mainnet.pool, abi: poolAbi, functionName: 'slot0', blockNumber: sell.receipt.blockNumber - 1n });
  const spot = Number(sqrtPriceX96) ** 2 / 2 ** 192 * 1e18; // micro-USDT per WHSK; WHSK is token0 on mainnet
  const [, answer, , updatedAt] = await pub.readContract({ address: mainnet.oracle, abi: feedAbi, functionName: 'latestRoundData' });
  const { timestamp } = await pub.getBlock({ blockNumber: sell.receipt.blockNumber });
  const oracleAge = Number(timestamp - updatedAt);
  t.diagnostic(JSON.stringify({
    dexPrice: Number(price.dexPrice) / 1e6, poolSpot: spot / 1e6, aproPrice: Number(price.oraclePrice) / 1e6,
    aproAgeHours: +(oracleAge / 3600).toFixed(2), deviationBps: price.deviationBps, hourChangeBps: price.hourChangeBps,
    twapAvailable: price.twapAvailable, guard: guardNames[price.guard], sellDecision: decisionNames[sell.OrderRecorded.decision],
    soldWhsk: 50, receivedUsdt: Number(sell.received) / 1e6, swapGas: Number(sell.receipt.gasUsed),
  }));
  assert.equal(price.spotTick, tick);
  assert.ok(Math.abs(Number(price.dexPrice) - spot) / spot < 0.01, 'reported price within 1% of the pool spot');
  assert.equal(price.oraclePrice, answer / 100n);
  assert.equal(price.oracleUpdatedAt, updatedAt);
  assert.ok(price.twapAvailable, 'mainnet pool answers observe([3600, 0])');
  if (oracleAge <= mainnet.maxOracleAge) {
    assert.equal(guardNames[price.guard], 'Passed', 'APRO check passes');
    assert.ok(price.deviationBps < mainnet.maxDeviationBps);
  } else {
    assert.equal(guardNames[price.guard], 'OracleStale', 'an APRO round older than maxOracleAge is flagged, not enforced');
  }
  assert.equal(sell.OrderRecorded.decision, 1);
  assert.equal(sell.spent, amountIn);
  assert.equal(sell.received, sell.quoted, 'router output equals the QuoterV2 quote');
  assert.equal(sell.SwapExecuted.amountOut, sell.received);
  assert.ok(sell.received >= sell.SwapExecuted.minOut);
  assert.ok(Math.abs(Number(sell.received) - 50 * spot * 0.997) / (50 * spot) < 0.01);

  version = await approvePolicy(9500);
  await send(mainnet.usdt, 'approve', [executor, sell.received], { contractAbi: tokenAbi });
  const whskBefore = await balance(mainnet.whsk);
  const buy = await swapOrder(version, 0, sell.received);
  t.diagnostic(JSON.stringify({ buyDecision: decisionNames[buy.OrderRecorded.decision], spentUsdt: Number(buy.spent) / 1e6,
    boughtWhsk: Number(buy.received) / 1e18, swapGas: Number(buy.receipt.gasUsed) }));
  assert.equal(buy.OrderRecorded.decision, 0);
  assert.equal(buy.spent, sell.received);
  assert.equal(buy.received, buy.quoted);
  assert.equal(await balance(mainnet.whsk), whskBefore + buy.received);
  assert.ok(buy.received > amountIn * 99n / 100n && buy.received < amountIn, 'round trip costs about two pool fees');
});

test('testnet fork: wrap HSK, sell WHSK through SwapRouter02, and the policy blocks the buy-back', { timeout: 240_000 }, async (t) => {
  const testnet = liveNetworks.testnet;
  const f = await fork(t, testnet);
  if (!f) return;
  const { executor, send, balance, approvePolicy, swapOrder } = f;

  let version = await approvePolicy(3000);
  const amountIn = parseEther('0.05');
  await send(testnet.whsk, 'deposit', [], { contractAbi: tokenAbi, value: amountIn });
  await send(testnet.whsk, 'approve', [executor, amountIn], { contractAbi: tokenAbi });
  const sell = await swapOrder(version, 1, amountIn);
  t.diagnostic(JSON.stringify({ dexPrice: Number(sell.LivePriceChecked.dexPrice) / 1e6, guard: guardNames[sell.LivePriceChecked.guard],
    hourChangeBps: sell.LivePriceChecked.hourChangeBps, twapAvailable: sell.LivePriceChecked.twapAvailable,
    soldWhsk: 0.05, receivedUsdt: Number(sell.received) / 1e18, swapGas: Number(sell.receipt.gasUsed) }));
  assert.equal(guardNames[sell.LivePriceChecked.guard], 'Off');
  assert.equal(sell.OrderRecorded.decision, 1);
  assert.equal(sell.spent, amountIn);
  assert.equal(sell.received, sell.quoted, 'router output equals the QuoterV2 quote');
  assert.equal(sell.SwapExecuted.amountOut, sell.received);

  // Testnet prices WHSK near 54 USDT, so the simulated 380 WHSK portfolio is 99.7% WHSK and the studio never
  // asks for a buy there: a 30% target wants a sell (WrongSide revert) and a 95% target is in band.
  await send(testnet.usdt, 'approve', [executor, sell.received], { contractAbi: tokenAbi });
  await assert.rejects(swapOrder(version, 0, sell.received), /WrongSide/);
  version = await approvePolicy(9500);
  const usdtBefore = await balance(testnet.usdt);
  const buy = await swapOrder(version, 0, sell.received);
  assert.deepEqual([buy.OrderRecorded.decision, buy.SwapBlocked.decision, buy.SwapExecuted], [2, 2, undefined]);
  assert.deepEqual([buy.spent, buy.received, await balance(testnet.usdt)], [0n, 0n, usdtBefore]);
});
