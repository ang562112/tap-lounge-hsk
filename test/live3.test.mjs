import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, createTestClient, createWalletClient, decodeEventLog, http, zeroAddress } from 'viem';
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
const sqrtFor = (price, whskIsToken0, scale) => whskIsToken0
  ? ceilSqrt(ceilDiv(price * Q192, scale)) : isqrt(Q192 * scale / price);
const changeBps = (ticks) => Math.trunc((1.0001 ** ticks - 1) * 1e4);
const D = { Buy: 0, Sell: 1, InBand: 2, Crash: 3, OrderLimit: 5, TurnoverLimit: 6, NoRoom: 7, PriceGuard: 8 };
const WHSK = 10n ** 18n;
const MAIN_PRICE = 80_000n; // 0.08 USDT per WHSK
const TEST_PRICE = 54_200_000n; // 54.2 USDT per WHSK, like testnet
const TICK = -301_656;

test('HskStrategyStudioV3 + HskWalletExecutorV4: the owner picks the side, the policy checks caps and balances', { timeout: 90_000 }, async (t) => {
  const [{ artifacts: live }, kit] = await Promise.all([buildLive(), buildTestKit()]);
  const { HskStrategyStudioV3: studioArt, HskWalletExecutorV4: executorArt, HskLiveQuoteReporter: reporterArt } = live;
  const { MockToken, MockQuietToken, MockPool, MockAggregator, MockRouter } = kit;
  const errors = [...executorArt.abi, ...reporterArt.abi, ...studioArt.abi].filter((item) => item.type === 'error');
  const abi = [...executorArt.abi.filter((item) => item.type !== 'error'),
    ...errors.filter((item, i) => errors.findIndex((other) => other.name === item.name) === i)];
  const eventAbi = [...executorArt.abi, ...studioArt.abi].filter((item) => item.type === 'event');

  const node = await startAnvil();
  assert.ok(node, 'local Anvil started');
  t.after(node.stop);
  const transport = http(node.url, { retryCount: 0 });
  const pub = createPublicClient({ chain: foundry, transport, cacheTime: 0 });
  const wallet = createWalletClient({ chain: foundry, transport });
  const clock = createTestClient({ mode: 'anvil', chain: foundry, transport });
  const [deployer, ownerA, ownerB, ownerC, ownerD, ownerE, ownerF, ownerG, ownerH, stranger] = await wallet.getAddresses();

  async function deploy(art, args = []) {
    const receipt = await receiptOf(pub, await wallet.deployContract({ account: deployer, abi: art.abi, bytecode: art.bytecode, args }));
    assert.equal(receipt.status, 'success');
    return receipt.contractAddress;
  }
  async function send(account, address, contractAbi, functionName, args = []) {
    const { request } = await pub.simulateContract({ account, address, abi: contractAbi, functionName, args });
    const receipt = await receiptOf(pub, await wallet.writeContract(request));
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  const events = (receipt) => Object.fromEntries(receipt.logs.flatMap((log) => {
    try { const event = decodeEventLog({ abi: eventAbi, ...log }); return [[event.eventName, event.args]]; } catch { return []; }
  }));
  const latest = async () => (await pub.getBlock({ blockTag: 'latest' })).timestamp;

  const studio = await deploy(studioArt);
  const whsk = await deploy(MockToken, [18]);
  const usdt6 = await deploy(MockQuietToken, [6]);
  const usdt18 = await deploy(MockToken, [18]);
  const poolMain = await deploy(MockPool, [whsk, usdt6]);
  const poolTest = await deploy(MockPool, [usdt18, whsk]);
  const feed = await deploy(MockAggregator, [8]);
  const router = await deploy(MockRouter);
  const routerCall = (functionName, args) => send(deployer, router, MockRouter.abi, functionName, args);
  await routerCall('setPool', [whsk, usdt6, 3000, poolMain]);
  await routerCall('setPool', [whsk, usdt18, 3000, poolTest]);
  await routerCall('setRate', [whsk, MAIN_PRICE * 997n / 1000n]); // poolMain sells pay USDT (6 dp)
  await routerCall('setRate', [usdt6, 10n ** 36n * 997n / (MAIN_PRICE * 1000n)]);
  const market = async (pool, sqrt, tick, meanTick = tick) => {
    await send(deployer, pool, MockPool.abi, 'setSlot0', [sqrt, tick]);
    await send(deployer, pool, MockPool.abi, 'setMeanTick', [meanTick, false]);
  };
  const oracle = async (answer) => send(deployer, feed, MockAggregator.abi, 'setRound', [answer, await latest(), false]);
  await market(poolMain, sqrtFor(MAIN_PRICE, true, 10n ** 18n), TICK);
  await market(poolTest, sqrtFor(TEST_PRICE, false, 10n ** 6n), 39_931);
  await oracle(8_000_000n);

  const executor = async (pool, usdt, feedAddress) => {
    const address = await deploy(executorArt, [studio, pool, router, whsk, usdt, 3000, feedAddress, 300, 86_400, 100]);
    return { address, reporter: await pub.readContract({ address, abi, functionName: 'reporter' }), usdt };
  };
  const main = await executor(poolMain, usdt6, feed);
  const testLayout = await executor(poolTest, usdt18, zeroAddress);
  const state = (owner) => pub.readContract({ address: studio, abi: studioArt.abi, functionName: 'state', args: [owner] });
  const approve = (owner, exec, targetBps, orderCap = 5_000_000n) =>
    send(owner, studio, studioArt.abi, 'approve', [exec.address, exec.reporter, targetBps, orderCap, 500]);
  const version = async (owner) => (await state(owner))[0].version;
  const tokenAbi = (token) => (token === usdt6 ? MockQuietToken.abi : MockToken.abi);
  const balance = (token, who) => pub.readContract({ address: token, abi: MockToken.abi, functionName: 'balanceOf', args: [who] });
  const fund = (owner, token, amount) => send(deployer, token, tokenAbi(token), 'mint', [owner, amount]);
  const allow = async (owner, exec, token, amount) => {
    if (token === usdt6) await send(owner, token, tokenAbi(token), 'approve', [exec.address, 0n]);
    await send(owner, token, tokenAbi(token), 'approve', [exec.address, amount]);
  };

  let nextId = 1n;
  async function swapArgs(owner, side, amountIn) {
    await clock.increaseTime({ seconds: 2 });
    await clock.mine({ blocks: 1 });
    return [await version(owner), `0x${(nextId++).toString(16).padStart(64, '0')}`, side, amountIn, 0n, (await latest()) + 120n];
  }
  const simulate = async (owner, exec, side, amountIn) =>
    pub.simulateContract({ account: owner, address: exec.address, abi, functionName: 'swapOrder', args: await swapArgs(owner, side, amountIn) });
  async function swap(owner, exec, side, amountIn) {
    const tokens = [whsk, exec.usdt];
    const before = await Promise.all(tokens.map((token) => balance(token, owner)));
    const receipt = await send(owner, exec.address, abi, 'swapOrder', await swapArgs(owner, side, amountIn));
    const after = await Promise.all(tokens.map((token) => balance(token, owner)));
    for (const token of tokens) assert.equal(await balance(token, exec.address), 0n, 'executor keeps nothing');
    return { ...events(receipt), deltaWhsk: after[0] - before[0], deltaUsdt: after[1] - before[1] };
  }
  const preview = (owner, exec, side, amountIn) =>
    pub.readContract({ address: exec.address, abi, functionName: 'previewDecision', args: [owner, side, amountIn] });

  await t.test('approve and state keep the v1 surface; balances are not stored', async () => {
    await assert.rejects(send(ownerA, studio, studioArt.abi, 'approve', [main.address, main.address, 3000, 5_000_000n, 500]), /InvalidPolicy/);
    const { Approved } = events(await approve(ownerA, main, 3000));
    assert.deepEqual([Approved.version, Approved.targetBps, Approved.orderCap, Approved.crashBps], [1n, 3000, 5_000_000n, 500]);
    const [policy, portfolio, quote, lastDecisionQuote] = await state(ownerA);
    assert.deepEqual([policy.active, policy.agent.toLowerCase(), policy.reporter.toLowerCase()], [true, main.address.toLowerCase(), main.reporter.toLowerCase()]);
    assert.deepEqual(portfolio, { whsk: 0n, cash: 0n, turnover: 0n });
    assert.deepEqual([quote.id, lastDecisionQuote], [0n, 0n]);
    await assert.rejects(pub.simulateContract({ account: stranger, address: studio, abi: studioArt.abi, functionName: 'evaluate',
      args: [ownerA, 1n, 1n, 0, 1_000_000n, WHSK, 0n] }), /QuoteUnavailable|Unauthorized/);
    assert.equal(executorArt.abi.some((item) => item.name === 'WrongSide'), false, 'v4 has no wrong-side revert');
  });

  await t.test('a WHSK-heavy wallet above its 30% target can buy right away, and can sell too', async () => {
    await fund(ownerA, whsk, 100n * WHSK); // 8 USDT of WHSK
    await fund(ownerA, usdt6, 2_000_000n); // 2 USDT, so 80% WHSK
    assert.deepEqual((await preview(ownerA, main, 0, 1_000_000n)).slice(0, 3), [D.Buy, 1_000_000n, 1_000_000n]);
    assert.deepEqual((await preview(ownerA, main, 1, 20n * WHSK)).slice(0, 3), [D.Sell, 1_600_000n, 1_600_000n]);
    await allow(ownerA, main, usdt6, 1_000_000n);
    const buy = await swap(ownerA, main, 0, 1_000_000n);
    assert.deepEqual([buy.OrderRecorded.decision, buy.OrderRecorded.amount, buy.SwapExecuted.side], [D.Buy, 1_000_000n, 0]);
    assert.deepEqual([buy.deltaUsdt, buy.deltaWhsk], [-1_000_000n, 1_000_000n * (10n ** 36n * 997n / (MAIN_PRICE * 1000n)) / WHSK]);
    const w = buy.WeightChecked;
    assert.deepEqual([w.whsk, w.usdt, w.whskValue, w.weightBps, w.targetBps], [100n * WHSK, 2_000_000n, 8_000_000n, 8000, 3000],
      'the weight and the reference target are recorded, but they do not decide the side');
    await allow(ownerA, main, whsk, 20n * WHSK);
    const sell = await swap(ownerA, main, 1, 20n * WHSK);
    assert.deepEqual([sell.OrderRecorded.decision, sell.OrderRecorded.amount, sell.SwapExecuted.amountOut], [D.Sell, 1_600_000n, 1_595_200n]);
    assert.deepEqual([sell.deltaWhsk, sell.deltaUsdt], [-20n * WHSK, 1_595_200n]);
    assert.equal((await state(ownerA))[1].turnover, 2_600_000n);
  });

  await t.test('a USDT-heavy wallet below its 70% target can sell right away', async () => {
    await approve(ownerB, main, 7000);
    await fund(ownerB, whsk, 10n * WHSK); // 0.8 USDT of WHSK
    await fund(ownerB, usdt6, 9_200_000n); // 8% WHSK
    await allow(ownerB, main, whsk, WHSK);
    const sell = await swap(ownerB, main, 1, WHSK);
    assert.deepEqual([sell.OrderRecorded.decision, sell.deltaWhsk, sell.WeightChecked.weightBps], [D.Sell, -WHSK, 800]);
  });

  await t.test('one larger allowance serves several orders; the executor still pulls only amountIn', async () => {
    await allow(ownerB, main, usdt6, 5_000_000n);
    const first = await swap(ownerB, main, 0, 1_000_000n);
    const second = await swap(ownerB, main, 0, 2_000_000n);
    assert.deepEqual([first.OrderRecorded.decision, second.OrderRecorded.decision, first.deltaUsdt, second.deltaUsdt],
      [D.Buy, D.Buy, -1_000_000n, -2_000_000n]);
    const left = await pub.readContract({ address: usdt6, abi: MockQuietToken.abi, functionName: 'allowance', args: [ownerB, main.address] });
    assert.equal(left, 2_000_000n);
  });

  await t.test('an order larger than the wallet holds is NoRoom and nothing moves; an empty wallet too', async () => {
    await approve(ownerC, main, 4000);
    await fund(ownerC, whsk, 5n * WHSK); // 0.4 USDT of WHSK
    await fund(ownerC, usdt6, 300_000n); // 0.3 USDT
    await allow(ownerC, main, usdt6, 1_000_000n);
    await allow(ownerC, main, whsk, 10n * WHSK);
    const buy = await swap(ownerC, main, 0, 500_000n);
    const sell = await swap(ownerC, main, 1, 6n * WHSK);
    assert.deepEqual([buy.OrderRecorded.decision, buy.SwapBlocked.decision, buy.deltaUsdt], [D.NoRoom, D.NoRoom, 0n]);
    assert.deepEqual([sell.OrderRecorded.decision, sell.deltaWhsk], [D.NoRoom, 0n]);
    const fits = await swap(ownerC, main, 1, 5n * WHSK);
    assert.deepEqual([fits.OrderRecorded.decision, fits.deltaWhsk], [D.Sell, -5n * WHSK], 'selling the whole balance is allowed');
    assert.equal((await state(ownerC))[1].turnover, 400_000n, 'held orders add nothing to the cumulative cap');
    await approve(ownerF, main, 5000);
    const empty = await swap(ownerF, main, 0, 1_000_000n);
    assert.deepEqual([empty.OrderRecorded.decision, empty.WeightChecked.weightBps], [D.NoRoom, 0]);
  });

  await t.test('the order cap and the cumulative 20 USDT cap still apply', async () => {
    await fund(ownerB, usdt6, 10_000_000n);
    await allow(ownerB, main, usdt6, 10_000_000n);
    const capped = await swap(ownerB, main, 0, 6_000_000n);
    assert.deepEqual([capped.OrderRecorded.decision, capped.deltaUsdt], [D.OrderLimit, 0n]);
    await approve(ownerE, main, 500, 20_000_000n);
    await fund(ownerE, whsk, 1000n * WHSK); // 80 USDT of WHSK
    await allow(ownerE, main, whsk, 251n * WHSK);
    assert.equal((await swap(ownerE, main, 1, 250n * WHSK)).OrderRecorded.decision, D.Sell);
    assert.equal((await state(ownerE))[1].turnover, 20_000_000n);
    assert.equal((await swap(ownerE, main, 1, WHSK)).OrderRecorded.decision, D.TurnoverLimit);
    await approve(ownerE, main, 500, 20_000_000n);
    assert.equal((await swap(ownerE, main, 1, WHSK)).OrderRecorded.decision, D.TurnoverLimit, 're-approval keeps the turnover');
  });

  await t.test('the crash rule blocks buys from the TWAP change; sells still run', async () => {
    await market(poolMain, sqrtFor(MAIN_PRICE, true, 10n ** 18n), TICK, TICK + 619);
    const crash = await swap(ownerB, main, 0, 1_000_000n);
    assert.deepEqual([crash.LivePriceChecked.hourChangeBps, crash.OrderRecorded.decision, crash.deltaUsdt], [changeBps(-619), D.Crash, 0n]);
    await allow(ownerB, main, whsk, WHSK);
    assert.equal((await swap(ownerB, main, 1, WHSK)).OrderRecorded.decision, D.Sell);
    await market(poolMain, sqrtFor(MAIN_PRICE, true, 10n ** 18n), TICK);
  });

  await t.test('the price guard still holds before the studio sees the order', async () => {
    await oracle(9_000_000n);
    assert.equal((await preview(ownerB, main, 0, 1_000_000n))[0], D.PriceGuard);
    const held = await swap(ownerB, main, 0, 1_000_000n);
    assert.deepEqual([held.OrderRecorded.decision, held.LivePriceChecked.guard, held.WeightChecked, held.deltaUsdt], [D.PriceGuard, 4, undefined, 0n]);
    await oracle(8_000_000n);
  });

  await t.test('order() records the decision for the chosen side without moving tokens', async () => {
    await clock.increaseTime({ seconds: 2 });
    const before = await balance(usdt6, ownerA);
    const turnover = (await state(ownerA))[1].turnover;
    const args = [await version(ownerA), `0x${'ab'.repeat(32)}`, 0, 500_000n, (await latest()) + 120n];
    const { OrderRecorded, WeightChecked } = events(await send(ownerA, main.address, abi, 'order', args));
    assert.deepEqual([OrderRecorded.decision, OrderRecorded.amount, WeightChecked.usdt], [D.Buy, 500_000n, before]);
    assert.equal(await balance(usdt6, ownerA), before);
    assert.equal((await state(ownerA))[1].turnover, turnover + 500_000n);
  });

  await t.test('testnet layout (USDT is token0 with 18 decimals): sell, then buy, with no re-approval', async () => {
    await routerCall('setRate', [whsk, TEST_PRICE * 10n ** 12n * 997n / 1000n]);
    await routerCall('setRate', [usdt18, 10n ** 36n * 997n / (TEST_PRICE * 10n ** 12n * 1000n)]);
    await approve(ownerG, testLayout, 3000);
    await fund(ownerG, whsk, 5n * WHSK / 100n); // 0.05 WHSK, about 2.71 USDT
    await allow(ownerG, testLayout, whsk, 3n * WHSK / 100n);
    const sell = await swap(ownerG, testLayout, 1, 3n * WHSK / 100n);
    assert.deepEqual([sell.OrderRecorded.decision, sell.OrderRecorded.amount, sell.LivePriceChecked.dexPrice, sell.LivePriceChecked.guard],
      [D.Sell, 1_626_000n, TEST_PRICE, 1]);
    assert.ok(sell.deltaUsdt > 16n * 10n ** 17n);
    // About 40% WHSK against a 30% target: v2 called a buy the wrong side. v3 runs it.
    await allow(ownerG, testLayout, usdt18, 5n * 10n ** 17n);
    const buy = await swap(ownerG, testLayout, 0, 5n * 10n ** 17n);
    assert.deepEqual([buy.OrderRecorded.decision, buy.OrderRecorded.amount, buy.deltaUsdt], [D.Buy, 500_000n, -5n * 10n ** 17n]);
    assert.ok(buy.deltaWhsk > 9n * 10n ** 15n);
    assert.equal(buy.WeightChecked.usdt, sell.deltaUsdt / 10n ** 12n, 'USDT balance normalised to micro-USDT');
    assert.equal((await preview(ownerG, testLayout, 0, 2n * 10n ** 18n))[0], D.NoRoom, 'a buy bigger than the USDT left is NoRoom');
  });

  await t.test('a gas floor keeps wallet gas estimates on the full price-check path', async () => {
    await allow(ownerA, main, whsk, WHSK);
    const args = await swapArgs(ownerA, 1, WHSK);
    const estimate = await pub.estimateContractGas({ account: ownerA, address: main.address, abi, functionName: 'swapOrder', args });
    assert.ok(estimate > 300_000n, `estimate ${estimate}`);
    await assert.rejects(pub.simulateContract({ account: ownerA, address: main.address, abi, functionName: 'swapOrder', args, gas: 250_000n }),
      /InsufficientGas/);
    const receipt = await receiptOf(pub, await wallet.writeContract({ account: ownerA, address: main.address, abi, functionName: 'swapOrder', args, gas: estimate }));
    const { LivePriceChecked, OrderRecorded } = events(receipt);
    assert.deepEqual([receipt.status, LivePriceChecked.twapAvailable, LivePriceChecked.guard, OrderRecorded.decision], ['success', true, 0, D.Sell]);
  });

  await t.test('only the approved agent can evaluate; a bad side reverts; assess needs an active policy', async () => {
    const { request } = await pub.simulateContract({ account: ownerH, address: studio, abi: studioArt.abi, functionName: 'approve',
      args: [stranger, ownerH, 3000, 5_000_000n, 500] });
    await receiptOf(pub, await wallet.writeContract(request));
    await send(ownerH, studio, studioArt.abi, 'reportQuote', [ownerH, 1n, 80_000n, 0, await latest()]);
    await assert.rejects(pub.simulateContract({ account: ownerA, address: studio, abi: studioArt.abi, functionName: 'evaluate',
      args: [ownerH, 1n, 1n, 1, 1_000_000n, 100n * WHSK, 0n] }), /Unauthorized/);
    await assert.rejects(pub.simulateContract({ account: stranger, address: studio, abi: studioArt.abi, functionName: 'evaluate',
      args: [ownerH, 1n, 1n, 2, 1_000_000n, 100n * WHSK, 0n] }), /InvalidSide/);
    const zero = events(await send(stranger, studio, studioArt.abi, 'evaluate', [ownerH, 1n, 1n, 1, 0n, 100n * WHSK, 0n]));
    assert.deepEqual([zero.DecisionRecorded.decision, zero.DecisionRecorded.amount], [D.NoRoom, 0n], 'requested 0 is not auto-sized');
    await send(ownerH, studio, studioArt.abi, 'pause');
    await assert.rejects(pub.readContract({ address: studio, abi: studioArt.abi, functionName: 'assess',
      args: [ownerH, 80_000n, 0, 0, 1_000_000n, WHSK, 0n] }), /InactivePolicy/);
  });
});
