import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPublicClient, createTestClient, createWalletClient, decodeErrorResult, decodeEventLog, encodeDeployData,
  encodeFunctionData, http,
  maxUint64, zeroAddress,
} from 'viem';
import { foundry } from 'viem/chains';
import { receiptOf, startAnvil } from '../scripts/anvil-harness.mjs';
import { buildLive, buildTestKit } from '../scripts/live-build.mjs';

const Q192 = 2n ** 192n;
const isqrt = (n) => {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + n / x) / 2n; }
  return x;
};
const ceilDiv = (a, b) => (a + b - 1n) / b;
const ceilSqrt = (n) => { const r = isqrt(n); return r * r === n ? r : r + 1n; };
/** sqrtPriceX96 whose pool price is exactly `price` micro-USDT per WHSK. */
const sqrtFor = (price, whskIsToken0, scale) => whskIsToken0
  ? ceilSqrt(ceilDiv(price * Q192, scale)) : isqrt(Q192 * scale / price);
const changeBps = (ticks) => Math.trunc((1.0001 ** ticks - 1) * 1e4);
const Guard = { Passed: 0, Off: 1, OracleStale: 2, OracleUnavailable: 3, OracleDeviation: 4, DexPriceOutOfRange: 5 };
const Decision = { Buy: 0, Sell: 1, InBand: 2, Crash: 3, OrderLimit: 5, PriceGuard: 8 };
// Real slot0 values read on 2026-11-27.
const MAINNET_SQRT = 22327640599957341365704n;
const MAINNET_TICK = -301656;
const TESTNET_SQRT = 10760551481216052667928864453n;
const TESTNET_TICK = -39931;

test('HskWalletExecutorV2 prices orders from the live pool with an oracle guard and swaps on HSKSwap', { timeout: 90_000 }, async (t) => {
  const [{ artifacts: live }, kit] = await Promise.all([buildLive(), buildTestKit()]);
  const { HskWalletExecutorV2: executorArt, HskLiveQuoteReporter: reporterArt } = live;
  const { HskStrategyStudio: studioArt, MockToken, MockQuietToken, MockPool, MockAggregator, MockRouter } = kit;
  const errorsOf = (...abis) => abis.flat().filter((item) => item.type === 'error');
  const uniqueErrors = (abi) => abi.filter((item, i) => abi.findIndex((other) => other.name === item.name) === i);
  const allErrors = uniqueErrors(errorsOf(executorArt.abi, reporterArt.abi, studioArt.abi));
  const executorAbi = [...executorArt.abi.filter((item) => item.type !== 'error'), ...allErrors];
  const eventAbi = [...executorArt.abi, ...studioArt.abi].filter((item) => item.type === 'event');

  const node = await startAnvil();
  assert.ok(node, 'local Anvil started');
  t.after(node.stop);
  const transport = http(node.url, { retryCount: 0 });
  const pub = createPublicClient({ chain: foundry, transport, cacheTime: 0 });
  const wallet = createWalletClient({ chain: foundry, transport });
  const clock = createTestClient({ mode: 'anvil', chain: foundry, transport });
  const [deployer, ownerA, ownerB, ownerC, ownerD, ownerE, ownerF, stranger, ownerG, ownerH] = await wallet.getAddresses();

  async function deploy(art, args = []) {
    const hash = await wallet.deployContract({ account: deployer, abi: art.abi, bytecode: art.bytecode, args });
    const receipt = await receiptOf(pub, hash);
    assert.equal(receipt.status, 'success');
    return receipt.contractAddress;
  }
  async function send(account, address, abi, functionName, args = []) {
    const { request } = await pub.simulateContract({ account, address, abi, functionName, args });
    const hash = await wallet.writeContract(request);
    const receipt = await receiptOf(pub, hash);
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  const events = (receipt) => receipt.logs.flatMap((log) => {
    try { return [{ address: log.address, ...decodeEventLog({ abi: eventAbi, ...log }) }]; } catch { return []; }
  });
  async function deployReverts(args) {
    const data = encodeDeployData({ abi: executorArt.abi, bytecode: executorArt.bytecode, args });
    try { await pub.call({ account: deployer, data }); }
    catch (error) {
      let cause = error;
      while (cause && !(typeof cause.data === 'string' && cause.data.startsWith('0x'))) cause = cause.cause;
      return decodeErrorResult({ abi: allErrors, data: cause.data }).errorName;
    }
    return null;
  }

  const studio = await deploy(studioArt);
  const whsk = await deploy(MockToken, [18]);
  const usdt6 = await deploy(MockQuietToken, [6]); // USDT style: no bool return values
  const usdt18 = await deploy(MockToken, [18]);
  const poolMain = await deploy(MockPool, [whsk, usdt6]);
  const poolTest = await deploy(MockPool, [usdt18, whsk]);
  const poolRev6 = await deploy(MockPool, [usdt6, whsk]);
  const feed = await deploy(MockAggregator, [8]);
  const router = await deploy(MockRouter);
  const routerCall = (functionName, routerArgs) => send(deployer, router, MockRouter.abi, functionName, routerArgs);
  await routerCall('setPool', [whsk, usdt6, 3000, poolMain]);
  await routerCall('setPool', [whsk, usdt18, 3000, poolTest]);
  await routerCall('setPool', [whsk, usdt6, 500, poolRev6]);
  await routerCall('setPool', [whsk, usdt18, 10_000, poolMain]); // deliberately wrong, for the reporter check
  const pool = (address, functionName, args) => send(deployer, address, MockPool.abi, functionName, args);
  async function market(address, sqrt, tick, meanTick = tick, observeReverts = false) {
    await pool(address, 'setSlot0', [sqrt, tick]);
    await pool(address, 'setMeanTick', [meanTick, observeReverts]);
  }
  const latest = async () => (await pub.getBlock({ blockTag: 'latest' })).timestamp;
  async function oracle(answer, age = 0n, reverts = false) {
    await send(deployer, feed, MockAggregator.abi, 'setRound', [answer, (await latest()) - age, reverts]);
  }

  const args = (poolAddress, usdt, oracleAddress, fee = 3000) =>
    [studio, poolAddress, router, whsk, usdt, fee, oracleAddress, 300, 86_400, 100];
  async function executor(constructorArgs) {
    const address = await deploy(executorArt, constructorArgs);
    const reporter = await pub.readContract({ address, abi: executorAbi, functionName: 'reporter' });
    return { address, reporter };
  }
  const main = await executor(args(poolMain, usdt6, feed));
  const testnet = await executor(args(poolTest, usdt18, zeroAddress));
  const reversed6 = await executor(args(poolRev6, usdt6, zeroAddress, 500));
  const preview = (exec) => pub.readContract({ address: exec.address, abi: executorAbi, functionName: 'previewQuote' });
  const state = (owner) => pub.readContract({ address: studio, abi: studioArt.abi, functionName: 'state', args: [owner] });
  const approve = (owner, exec, targetBps, orderCap = 5_000_000n) =>
    send(owner, studio, studioArt.abi, 'approve', [exec.address, exec.reporter, targetBps, orderCap, 500]);

  let nextId = 1n;
  const orderId = () => `0x${(nextId++).toString(16).padStart(64, '0')}`;
  async function orderArgs(version, side, amount, id = orderId()) {
    await clock.increaseTime({ seconds: 2 });
    await clock.mine({ blocks: 1 });
    return [version, id, side, amount, (await latest()) + 120n];
  }
  const simulate = (owner, exec, orderArguments) =>
    pub.simulateContract({ account: owner, address: exec.address, abi: executorAbi, functionName: 'order', args: orderArguments });
  async function order(owner, exec, version, side, amount) {
    const orderArguments = await orderArgs(version, side, amount);
    const receipt = await send(owner, exec.address, executorAbi, 'order', orderArguments);
    const logs = events(receipt);
    const recorded = logs.find((log) => log.eventName === 'OrderRecorded');
    const price = logs.find((log) => log.eventName === 'LivePriceChecked');
    assert.equal(recorded.address.toLowerCase(), exec.address.toLowerCase());
    assert.equal(price.address.toLowerCase(), exec.address.toLowerCase());
    assert.equal(price.args.orderId, orderArguments[1]);
    return { receipt, logs, recorded: recorded.args, price: price.args, args: orderArguments };
  }

  const mainPrice = MAINNET_SQRT * MAINNET_SQRT * 10n ** 18n / Q192;
  const freshOracle = 7_981_211n; // APRO HSK/USD answer on 2026-11-27, 8 decimals.

  await t.test('the constructor rejects pools for other tokens, a missing oracle and bad limits', async () => {
    const good = args(poolMain, usdt6, feed);
    const tweak = (index, value) => good.map((item, i) => (i === index ? value : item));
    assert.equal(await deployReverts(good), null);
    assert.equal(await deployReverts(args(poolMain, usdt18, zeroAddress)), 'InvalidConfig', 'router pool mismatch');
    assert.equal(await deployReverts(args(poolMain, usdt18, zeroAddress, 10_000)), 'InvalidConfig', 'pool tokens mismatch');
    assert.equal(await deployReverts(tweak(6, stranger)), 'InvalidConfig', 'oracle without code');
    assert.equal(await deployReverts(tweak(7, 0)), 'InvalidConfig', 'maxDeviationBps 0');
    assert.equal(await deployReverts(tweak(8, 30)), 'InvalidConfig', 'maxOracleAge too short');
    assert.equal(await deployReverts(tweak(9, 49)), 'InvalidConfig', 'maxSlippageBps too small');
    assert.equal(await deployReverts(tweak(9, 2001)), 'InvalidConfig', 'maxSlippageBps too large');
    assert.equal(await deployReverts(tweak(2, stranger)), 'InvalidConfig', 'router without code');
    assert.equal(await deployReverts(tweak(0, stranger)), 'InvalidConfig', 'studio without code');
    const config = (functionName) => pub.readContract({ address: main.reporter, abi: reporterArt.abi, functionName });
    assert.deepEqual(
      [await config('whskIsToken0'), await config('priceScale'), await config('oracleDecimals'), (await config('executor')).toLowerCase()],
      [true, 10n ** 18n, 8, main.address.toLowerCase()],
    );
    assert.equal(await pub.readContract({ address: testnet.reporter, abi: reporterArt.abi, functionName: 'whskIsToken0' }), false);
  });

  await t.test('slot0 converts to micro-USDT per WHSK with WHSK as token0 (mainnet layout)', async () => {
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK);
    const quote = await preview(main);
    assert.equal(quote.dexPrice, mainPrice);
    assert.ok(mainPrice > 79_000n && mainPrice < 80_000n, `mainnet spot ${mainPrice}`);
    await market(poolMain, sqrtFor(100_000n, true, 10n ** 18n), MAINNET_TICK);
    assert.equal((await preview(main)).dexPrice, 100_000n, 'the v1 demo quote 0.10 USDT is 100_000');
  });

  await t.test('slot0 converts with USDT as token0, including the 54 USDT testnet price', async () => {
    await market(poolTest, TESTNET_SQRT, TESTNET_TICK);
    const testnetPrice = Q192 * 10n ** 6n / (TESTNET_SQRT * TESTNET_SQRT);
    const quote = await preview(testnet);
    assert.equal(quote.dexPrice, testnetPrice);
    assert.ok(testnetPrice > 50_000_000n && testnetPrice < 60_000_000n, `testnet spot ${testnetPrice}`);
    assert.equal(quote.guard, Guard.Off);
    assert.equal(quote.oraclePrice, 0n);
    await market(poolTest, sqrtFor(54_200_000n, false, 10n ** 6n), TESTNET_TICK);
    assert.equal((await preview(testnet)).dexPrice, 54_200_000n);
    await market(poolRev6, sqrtFor(79_420n, false, 10n ** 18n), 301_656);
    assert.equal((await preview(reversed6)).dexPrice, 79_420n);
  });

  await t.test('the one-hour change comes from the pool TWAP, in WHSK terms for both orderings', async () => {
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK, MAINNET_TICK - 100);
    let quote = await preview(main);
    assert.deepEqual([quote.twapAvailable, quote.spotTick, quote.twapTick, quote.hourChangeBps],
      [true, MAINNET_TICK, MAINNET_TICK - 100, changeBps(100)]);
    assert.equal(quote.hourChangeBps, 100);
    await market(poolTest, TESTNET_SQRT, TESTNET_TICK, TESTNET_TICK - 100);
    quote = await preview(testnet);
    assert.deepEqual([quote.twapTick, quote.hourChangeBps], [TESTNET_TICK - 100, changeBps(-100)]);
    assert.equal(quote.hourChangeBps, -99, 'a higher USDT/WHSK tick is a lower WHSK price');
    await pool(poolMain, 'setCumulatives', [0n, BigInt(MAINNET_TICK) * 3600n - 1n]);
    assert.equal((await preview(main)).twapTick, MAINNET_TICK - 1, 'negative means round toward negative infinity');
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK, MAINNET_TICK + 619);
    assert.equal((await preview(main)).hourChangeBps, changeBps(-619));
  });

  await t.test('a fresh oracle within 300 bp lets the order trade and records the evidence', async () => {
    await approve(ownerA, main, 1000);
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK, MAINNET_TICK - 9);
    await oracle(freshOracle);
    const { recorded, price, logs } = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.equal(recorded.owner.toLowerCase(), ownerA.toLowerCase());
    assert.deepEqual([recorded.version, recorded.side, recorded.decision, recorded.requested, recorded.amount],
      [1n, 1, Decision.Sell, 1_000_000n, 1_000_000n]);
    assert.deepEqual(price, {
      owner: price.owner, orderId: price.orderId, quoteId: 1n, dexPrice: mainPrice, hourChangeBps: 9, twapAvailable: true,
      spotTick: MAINNET_TICK, twapTick: MAINNET_TICK - 9, oraclePrice: 79_812n, oracleUpdatedAt: price.oracleUpdatedAt,
      deviationBps: Number((79_812n - mainPrice) * 10_000n / 79_812n), guard: Guard.Passed,
    });
    assert.ok(price.deviationBps >= 45 && price.deviationBps <= 55);
    const quoted = logs.find((log) => log.eventName === 'QuoteReported');
    assert.deepEqual([quoted.address.toLowerCase(), quoted.args.price, quoted.args.hourChangeBps], [studio.toLowerCase(), mainPrice, 9]);
    assert.ok(logs.some((log) => log.eventName === 'DecisionRecorded'));
    assert.equal((await state(ownerA))[1].turnover, 1_000_000n);
  });

  await t.test('a fresh oracle more than 300 bp away holds the order before the studio sees a quote', async () => {
    await oracle(9_000_000n);
    const before = await state(ownerA);
    const { recorded, price, logs, args: sent } = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.deepEqual([recorded.decision, recorded.amount, price.quoteId, price.guard, price.oraclePrice, price.deviationBps],
      [Decision.PriceGuard, 0n, 0n, Guard.OracleDeviation, 90_000n, Number((90_000n - mainPrice) * 10_000n / 90_000n)]);
    assert.equal(logs.filter((log) => log.address.toLowerCase() === studio.toLowerCase()).length, 0);
    assert.deepEqual(await state(ownerA), before);
    assert.equal(await pub.readContract({ address: main.address, abi: executorAbi, functionName: 'handled', args: [ownerA, sent[1]] }), true);
    await assert.rejects(simulate(ownerA, main, [...sent.slice(0, 4), sent[4] + 10n]), /AlreadyHandled/);
  });

  await t.test('a stale or unavailable oracle is flagged in the event but does not block trading', async () => {
    await oracle(9_000_000n, 86_401n);
    let result = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.deepEqual([result.price.guard, result.price.oraclePrice, result.recorded.decision],
      [Guard.OracleStale, 90_000n, Decision.Sell]);
    assert.ok(result.price.deviationBps > 1000, 'deviation is still reported for the audit trail');
    await oracle(freshOracle, 0n, true);
    result = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.deepEqual([result.price.guard, result.price.oraclePrice, result.recorded.decision], [Guard.OracleUnavailable, 0n, Decision.Sell]);
    await oracle(0n);
    result = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.deepEqual([result.price.guard, result.recorded.decision], [Guard.OracleUnavailable, Decision.Sell]);
    await oracle(freshOracle, 86_000n);
    assert.equal((await preview(main)).guard, Guard.Passed, 'a round inside maxOracleAge is enforced');
    assert.equal((await state(ownerA))[1].turnover, 4_000_000n);
  });

  await t.test('observe() failure falls back to a zero change, is flagged and still trades', async () => {
    await oracle(freshOracle);
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK, MAINNET_TICK, true);
    const { price, recorded } = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.deepEqual([price.twapAvailable, price.twapTick, price.hourChangeBps, price.guard, recorded.decision],
      [false, 0, 0, Guard.Passed, Decision.Sell]);
  });

  await t.test('without an oracle (testnet layout) a 54 USDT price trades within the policy', async () => {
    await market(poolTest, sqrtFor(54_200_000n, false, 10n ** 6n), TESTNET_TICK);
    await approve(ownerC, testnet, 3000);
    const { recorded, price } = await order(ownerC, testnet, 1n, 1, 1_000_000n);
    assert.deepEqual([recorded.decision, recorded.amount, price.guard, price.dexPrice], [Decision.Sell, 1_000_000n, Guard.Off, 54_200_000n]);
    const [, portfolio, quote] = await state(ownerC);
    assert.equal(quote.price, 54_200_000n);
    assert.equal(portfolio.whsk, 380n * 10n ** 18n - ceilDiv(10n ** 24n, 54_200_000n));
    assert.equal(portfolio.cash, 62_000_000n + 997_000n);
    // 380 starting WHSK are worth about 20,600 USDT here (99.7% WHSK), so a buy never comes up on testnet:
    // a 95% target is already inside its +-5 point band.
    await approve(ownerD, testnet, 9500);
    const idle = await order(ownerD, testnet, 1n, 0, 1_000_000n);
    assert.deepEqual([idle.recorded.decision, idle.recorded.amount], [Decision.InBand, 0n]);
  });

  await t.test('policy limits and order checks still apply', async () => {
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK);
    await oracle(freshOracle);
    const capped = await order(ownerA, main, 1n, 1, 6_000_000n);
    assert.deepEqual([capped.recorded.decision, capped.recorded.amount], [Decision.OrderLimit, 0n]);
    await assert.rejects(simulate(ownerA, main, await orderArgs(1n, 0, 1_000_000n)), /WrongSide/);
    const expired = await orderArgs(1n, 1, 1_000_000n);
    await assert.rejects(simulate(ownerA, main, [...expired.slice(0, 4), expired[4] - 200n]), /ExpiredOrder/);
    await assert.rejects(simulate(ownerA, main, [1n, `0x${'0'.repeat(64)}`, 1, 1_000_000n, expired[4]]), /InvalidOrder/);
    await assert.rejects(simulate(ownerA, main, [1n, orderId(), 1, 9_999n, expired[4]]), /InvalidOrder/);
    await assert.rejects(simulate(ownerA, main, await orderArgs(2n, 1, 1_000_000n)), /WrongVersion/);
    await assert.rejects(simulate(ownerE, main, await orderArgs(1n, 1, 1_000_000n)), /InactivePolicy/);
    await approve(ownerF, testnet, 3000);
    await assert.rejects(simulate(ownerF, main, await orderArgs(1n, 1, 1_000_000n)), /Unauthorized/);
  });

  await t.test('the crash rule reads the TWAP change and blocks new buys', async () => {
    await approve(ownerB, main, 9500);
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK, MAINNET_TICK + 619);
    await oracle(freshOracle);
    const crash = await order(ownerB, main, 1n, 0, 1_000_000n);
    assert.deepEqual([crash.price.hourChangeBps, crash.recorded.decision, crash.recorded.amount], [changeBps(-619), Decision.Crash, 0n]);
    assert.ok(crash.price.hourChangeBps <= -500);
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK, MAINNET_TICK + 300);
    const buy = await order(ownerB, main, 1n, 0, 1_000_000n);
    assert.deepEqual([buy.price.hourChangeBps, buy.recorded.decision, buy.recorded.amount], [changeBps(-300), Decision.Buy, 1_000_000n]);
  });

  await t.test('a held order still checks the policy state with the studio errors', async () => {
    await oracle(9_000_000n);
    await assert.rejects(simulate(ownerB, main, await orderArgs(2n, 0, 1_000_000n)), /WrongVersion/);
    await assert.rejects(simulate(ownerF, main, await orderArgs(1n, 1, 1_000_000n)), /Unauthorized/);
    await send(ownerB, studio, studioArt.abi, 'pause');
    await assert.rejects(simulate(ownerB, main, await orderArgs(1n, 0, 1_000_000n)), /InactivePolicy/);
  });

  await t.test('a DEX price outside the studio range holds the order', async () => {
    await oracle(freshOracle);
    await market(poolMain, 2n ** 100n, MAINNET_TICK);
    let quote = await preview(main);
    assert.deepEqual([quote.dexPrice, quote.guard], [maxUint64, Guard.DexPriceOutOfRange]);
    const held = await order(ownerA, main, 1n, 1, 1_000_000n);
    assert.deepEqual([held.recorded.decision, held.price.guard, held.price.quoteId], [Decision.PriceGuard, Guard.DexPriceOutOfRange, 0n]);
    await market(poolMain, 1n, MAINNET_TICK);
    quote = await preview(main);
    assert.deepEqual([quote.dexPrice, quote.guard], [0n, Guard.DexPriceOutOfRange]);
  });

  await t.test('only the executor can report a quote', async () => {
    await assert.rejects(
      pub.simulateContract({ account: stranger, address: main.reporter, abi: reporterArt.abi, functionName: 'report', args: [ownerA, 1n] }),
      /Unauthorized/,
    );
  });

  // Real-swap path. The mock router pulls tokenIn like SwapRouter02 and pays out at a fixed rate.
  const tokenAbi = MockToken.abi;
  const balance = (token, who) => pub.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [who] });
  const allowance = (token, from, to) => pub.readContract({ address: token, abi: tokenAbi, functionName: 'allowance', args: [from, to] });
  const mint = (token, to, amount) => send(deployer, token, tokenAbi, 'mint', [to, amount]);
  const permit = (owner, token, amount) =>
    send(owner, token, token === usdt6 ? MockQuietToken.abi : tokenAbi, 'approve', [main.address, amount]);
  const sellRate = mainPrice * 997n / 1000n; // raw USDT (6 dp) per 1e18 raw WHSK, after the 0.3% fee
  const buyRate = 10n ** 36n * 997n / (mainPrice * 1000n); // raw WHSK per 1e18 raw USDT
  async function swapArgs(version, side, amountIn, minOut = 0n, id = orderId()) {
    await clock.increaseTime({ seconds: 2 });
    await clock.mine({ blocks: 1 });
    return [version, id, side, amountIn, minOut, (await latest()) + 120n];
  }
  const simulateSwap = async (owner, swapArguments) =>
    pub.simulateContract({ account: owner, address: main.address, abi: executorAbi, functionName: 'swapOrder', args: swapArguments });
  async function swap(owner, version, side, amountIn, minOut = 0n) {
    const swapArguments = await swapArgs(version, side, amountIn, minOut);
    const receipt = await send(owner, main.address, executorAbi, 'swapOrder', swapArguments);
    const logs = events(receipt);
    const pick = (name) => logs.find((log) => log.eventName === name)?.args;
    return { logs, recorded: pick('OrderRecorded'), price: pick('LivePriceChecked'), executed: pick('SwapExecuted'),
      blocked: pick('SwapBlocked'), args: swapArguments };
  }
  async function noTokensLeft() {
    for (const token of [whsk, usdt6]) {
      assert.equal(await balance(token, main.address), 0n, 'executor holds no tokens');
      assert.equal(await allowance(token, main.address, router), 0n, 'router allowance reset');
    }
  }

  await t.test('swapOrder sells real WHSK through the router and pays the owner directly', async () => {
    await send(ownerA, studio, studioArt.abi, 'pause');
    await market(poolMain, MAINNET_SQRT, MAINNET_TICK);
    await oracle(freshOracle);
    await routerCall('setRate', [whsk, sellRate]);
    await routerCall('setRate', [usdt6, buyRate]);
    await routerCall('setMode', [0, '0x']);
    await approve(ownerG, main, 1000);
    const amountIn = 20n * 10n ** 18n;
    await mint(whsk, ownerG, amountIn);
    await permit(ownerG, whsk, amountIn);
    const [notional, floorOut] = await pub.readContract({ address: main.address, abi: executorAbi, functionName: 'previewSwap', args: [1, amountIn] });
    assert.equal(notional, 20n * mainPrice);
    assert.equal(floorOut, 20n * mainPrice * 9_900n / 10_000n);
    const turnover = (await state(ownerG))[1].turnover;
    const { recorded, price, executed, blocked } = await swap(ownerG, 1n, 1, amountIn);
    assert.equal(blocked, undefined);
    assert.deepEqual([recorded.decision, recorded.requested, recorded.amount, price.guard], [Decision.Sell, notional, notional, Guard.Passed]);
    assert.equal(executed.owner.toLowerCase(), ownerG.toLowerCase());
    assert.deepEqual(
      [executed.side, executed.tokenIn.toLowerCase(), executed.tokenOut.toLowerCase(), executed.amountIn, executed.amountOut, executed.minOut, executed.dexPrice],
      [1, whsk.toLowerCase(), usdt6.toLowerCase(), amountIn, 20n * sellRate, floorOut, mainPrice],
    );
    assert.deepEqual([await balance(whsk, ownerG), await balance(usdt6, ownerG)], [0n, 20n * sellRate]);
    assert.equal((await state(ownerG))[1].turnover, turnover + notional);
    await noTokensLeft();
  });

  await t.test('swapOrder buys WHSK with USDT-style USDT, twice, resetting the router allowance', async () => {
    await approve(ownerH, main, 9500);
    for (let i = 0; i < 2; i++) {
      await mint(usdt6, ownerH, 1_000_000n);
      await permit(ownerH, usdt6, 1_000_000n);
      const before = await balance(whsk, ownerH);
      const { recorded, executed } = await swap(ownerH, 1n, 0, 1_000_000n);
      assert.deepEqual([recorded.decision, recorded.amount, executed.side, executed.amountOut],
        [Decision.Buy, 1_000_000n, 0, 1_000_000n * buyRate / 10n ** 18n]);
      assert.equal(executed.minOut, 10n ** 24n / mainPrice * 9_900n / 10_000n);
      assert.equal(await balance(whsk, ownerH), before + executed.amountOut);
      assert.equal(await balance(usdt6, ownerH), 0n);
      await noTokensLeft();
    }
  });

  await t.test('a blocked or held swapOrder records the decision and moves no tokens', async () => {
    const amountIn = 80n * 10n ** 18n; // about 6.35 USDT, over the 5 USDT order cap
    await mint(whsk, ownerG, amountIn);
    await permit(ownerG, whsk, amountIn);
    const calls = await pub.readContract({ address: router, abi: MockRouter.abi, functionName: 'calls' });
    const capped = await swap(ownerG, 1n, 1, amountIn);
    assert.deepEqual([capped.recorded.decision, capped.recorded.amount, capped.executed], [Decision.OrderLimit, 0n, undefined]);
    assert.deepEqual([capped.blocked.side, capped.blocked.tokenIn.toLowerCase(), capped.blocked.amountIn, capped.blocked.decision],
      [1, whsk.toLowerCase(), amountIn, Decision.OrderLimit]);
    await oracle(9_000_000n);
    const held = await swap(ownerG, 1n, 1, 10n ** 18n);
    assert.deepEqual([held.recorded.decision, held.blocked.decision, held.price.guard, held.price.quoteId],
      [Decision.PriceGuard, Decision.PriceGuard, Guard.OracleDeviation, 0n]);
    await oracle(freshOracle);
    assert.equal(await pub.readContract({ address: router, abi: MockRouter.abi, functionName: 'calls' }), calls);
    assert.equal(await balance(whsk, ownerG), amountIn);
    await assert.rejects(simulateSwap(ownerH, await swapArgs(1n, 1, 10n ** 18n)), /WrongSide/);
    await noTokensLeft();
  });

  await t.test('swapOrder enforces deadline, size, token pull, slippage floor and output checks', async () => {
    const one = 10n ** 18n;
    await assert.rejects(simulateSwap(ownerG, [...(await swapArgs(1n, 1, one)).slice(0, 5), 1n]), /ExpiredOrder/);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, 0n)), /InvalidOrder/);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 0, 9_999n)), /InvalidOrder/, 'below 0.01 USDT');
    await send(ownerG, whsk, tokenAbi, 'approve', [main.address, 0n]);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, one)), /TokenCallFailed/);
    await permit(ownerG, whsk, 10n * one);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, one, sellRate + 1n)), /Too little received/, 'owner minOut');
    await routerCall('setRate', [whsk, mainPrice * 980n / 1000n]);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, one)), /Too little received/, '1% floor below spot');
    await routerCall('setRate', [whsk, sellRate]);
    await routerCall('setMode', [1, '0x']);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, one)), /InsufficientOutput/);
    await routerCall('setMode', [2, '0x']);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, one)), /LeftoverBalance/);
    const reentry = encodeFunctionData({ abi: executorAbi, functionName: 'swapOrder', args: await swapArgs(1n, 1, one) });
    await routerCall('setMode', [3, reentry]);
    await assert.rejects(simulateSwap(ownerG, await swapArgs(1n, 1, one)), /Reentrancy/);
    await routerCall('setMode', [0, '0x']);
    const ok = await swap(ownerG, 1n, 1, one, sellRate);
    assert.equal(ok.executed.amountOut, sellRate);
    await noTokensLeft();
  });
});
