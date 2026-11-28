import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPublicClient, createTestClient, createWalletClient, decodeEventLog, defineChain, http, keccak256, parseAbi,
  parseEther, stringToHex,
} from 'viem';
import { receiptOf, startAnvil } from '../scripts/anvil-harness.mjs';
import { buildLive } from '../scripts/live-build.mjs';
import { constructorArgs, decisionNames, guardNames, liveNetworks } from '../scripts/live-config.mjs';

// HskStrategyStudioV3 + HskWalletExecutorV4 on local forks of HSK mainnet and testnet: the owner picks the side.
// A fresh wallet wraps HSK, sells, then buys back with no new approval of the policy, through the real
// SwapRouter02, using one token allowance per token for both orders.
// Set HSK_SKIP_FORK=1 to skip. Each test skips itself when its fork cannot start.
const tokenAbi = parseAbi([
  'function deposit() payable', 'function approve(address spender, uint256 amount)',
  'function balanceOf(address account) view returns (uint256)',
]);
const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)',
]);
const accessAbi = parseAbi(['function addAccess(address user)', 'function accessController() view returns (address)',
  'function owner() view returns (address)']);

async function fork(t, network, label) {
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
  const rpc = (method, params) => pub.request({ method, params });

  const { artifacts } = await buildLive();
  const { HskStrategyStudioV3: studioArt, HskWalletExecutorV4: executorArt, HskLiveQuoteReporter: reporterArt } = artifacts;
  const [deployer] = await wallet.getAddresses();
  const deploy = async (art, args = []) => {
    const receipt = await receiptOf(pub, await wallet.deployContract({ account: deployer, abi: art.abi, bytecode: art.bytecode, args }));
    assert.equal(receipt.status, 'success');
    assert.equal(await pub.getCode({ address: receipt.contractAddress }), art.deployedBytecode);
    return receipt.contractAddress;
  };
  const studio = await deploy(studioArt);
  const executor = await deploy(executorArt, constructorArgs(network, studio));
  const reporter = await pub.readContract({ address: executor, abi: executorArt.abi, functionName: 'reporter' });
  assert.equal(await pub.getCode({ address: reporter }), reporterArt.deployedBytecode);

  // A fresh address with no WHSK or USDT, so the weights come only from what this test does.
  const owner = `0x${keccak256(stringToHex(`hsk-live3-fork-owner-${label}`)).slice(-40)}`;
  await rpc('anvil_impersonateAccount', [owner]);
  await rpc('anvil_setBalance', [owner, '0x3635c9adc5dea00000']);

  const errors = [...executorArt.abi, ...studioArt.abi].filter((item) => item.type === 'error');
  const abi = [...executorArt.abi.filter((item) => item.type !== 'error'),
    ...studioArt.abi.filter((item) => item.type !== 'error' && item.type !== 'constructor'),
    ...errors.filter((item, i) => errors.findIndex((other) => other.name === item.name) === i)];
  async function send(address, functionName, args, { contractAbi = abi, value, account = owner } = {}) {
    const { request } = await pub.simulateContract({ account, address, abi: contractAbi, functionName, args, value });
    const receipt = await receiptOf(pub, await wallet.writeContract(request));
    assert.equal(receipt.status, 'success');
    return receipt;
  }
  const events = (receipt) => Object.fromEntries(receipt.logs.flatMap((log) => {
    try { const event = decodeEventLog({ abi, ...log }); return [[event.eventName, event.args]]; } catch { return []; }
  }));
  const balance = (token, who = owner) => pub.readContract({ address: token, abi: tokenAbi, functionName: 'balanceOf', args: [who] });
  async function approvePolicy(targetBps) {
    const { Approved } = events(await send(studio, 'approve', [executor, reporter, targetBps, 5_000_000n, 500]));
    return Approved.version;
  }
  let nonce = 0;
  async function swapArgs(version, side, amountIn) {
    // The contracts need each order of a wallet to carry a later quote time than the one before. Two blocks mined in the
    // same wall-clock second share a timestamp on Anvil, which made this test fail now and then with InvalidQuote.
    await clock.increaseTime({ seconds: 2 });
    await clock.mine({ blocks: 1 });
    const { timestamp } = await pub.getBlock({ blockTag: 'latest' });
    return [version, `0x${(++nonce).toString(16).padStart(2, '0').repeat(32)}`, side, amountIn, 0n, timestamp + 120n];
  }
  const approved = new Set();
  async function swapOrder(version, side, amountIn, allowance = amountIn * 4n) {
    const tokenIn = side === 0 ? network.usdt : network.whsk;
    const tokenOut = side === 0 ? network.whsk : network.usdt;
    if (!approved.has(tokenIn)) {
      await send(tokenIn, 'approve', [executor, allowance], { contractAbi: tokenAbi });
      approved.add(tokenIn);
    }
    const { result: [quoted] } = await pub.simulateContract({ address: network.quoter, abi: quoterAbi, functionName: 'quoteExactInputSingle',
      args: [{ tokenIn, tokenOut, amountIn, fee: network.fee, sqrtPriceLimitX96: 0n }] });
    const before = [await balance(tokenIn), await balance(tokenOut)];
    const receipt = await send(executor, 'swapOrder', await swapArgs(version, side, amountIn));
    const after = [await balance(tokenIn), await balance(tokenOut)];
    for (const token of [network.whsk, network.usdt]) assert.equal(await balance(token, executor), 0n, 'executor keeps nothing');
    return { receipt, quoted, spent: before[0] - after[0], received: after[1] - before[1], ...events(receipt) };
  }
  const decide = (side, amountIn) => pub.readContract({ address: executor, abi, functionName: 'previewDecision', args: [owner, side, amountIn] });
  const preview = () => pub.readContract({ address: executor, abi, functionName: 'previewQuote' });
  return { pub, wallet, rpc, owner, executor, reporter, send, balance, approvePolicy, swapOrder, decide, preview };
}

const summary = (step, result, unitsOut) => JSON.stringify({
  step, decision: decisionNames[result.OrderRecorded.decision], weightBps: result.WeightChecked?.weightBps,
  targetBps: result.WeightChecked?.targetBps, dexPrice: Number(result.LivePriceChecked.dexPrice) / 1e6,
  guard: guardNames[result.LivePriceChecked.guard], received: Number(result.received) / unitsOut, gas: Number(result.receipt.gasUsed),
});

test('mainnet fork: a fresh wallet sells, then buys back right away, through SwapRouter02', { timeout: 240_000 }, async (t) => {
  const mainnet = liveNetworks.mainnet;
  const f = await fork(t, mainnet, 'mainnet');
  if (!f) return;
  const { pub, wallet, rpc, reporter, send, approvePolicy, swapOrder, decide, preview } = f;

  // APRO lets a contract read the feed only after addAccess. Simulate that on the fork.
  assert.equal(guardNames[(await preview()).guard], 'OracleUnavailable');
  const controller = await pub.readContract({ address: mainnet.oracle, abi: accessAbi, functionName: 'accessController' });
  const admin = await pub.readContract({ address: controller, abi: accessAbi, functionName: 'owner' });
  await rpc('anvil_impersonateAccount', [admin]);
  await rpc('anvil_setBalance', [admin, '0x56bc75e2d63100000']);
  await receiptOf(pub, await wallet.writeContract({ account: admin, address: controller, abi: accessAbi, functionName: 'addAccess', args: [reporter] }));

  const version = await approvePolicy(3000);
  await send(mainnet.whsk, 'deposit', [], { contractAbi: tokenAbi, value: parseEther('50') });
  // No USDT yet: a buy is NoRoom, not a revert.
  assert.equal((await decide(0, 100_000n))[0], 7);
  const sell = await swapOrder(version, 1, parseEther('30'), parseEther('50'));
  t.diagnostic(summary('sell 30 WHSK', sell, 1e6));
  assert.equal(sell.OrderRecorded.decision, 1);
  assert.equal(sell.WeightChecked.weightBps, 10_000);
  assert.ok(['Passed', 'OracleStale'].includes(guardNames[sell.LivePriceChecked.guard]));
  assert.equal(sell.spent, parseEther('30'));
  assert.equal(sell.received, sell.quoted, 'router output equals the QuoterV2 quote');

  // About 40% WHSK against a 30% target: v2 would have refused a buy. Same policy version, buy runs.
  const buy = await swapOrder(version, 0, 1_000_000n, 5_000_000n);
  t.diagnostic(summary('buy with 1 USDT', buy, 1e18));
  assert.equal(buy.OrderRecorded.decision, 0);
  assert.ok(buy.WeightChecked.weightBps > 3500 && buy.WeightChecked.weightBps < 4500, 'about 40% WHSK after the sell');
  assert.equal(buy.WeightChecked.usdt, sell.received, 'checked against the balance before the buy');
  assert.equal(buy.spent, 1_000_000n);
  assert.equal(buy.received, buy.quoted);
  const second = await swapOrder(version, 0, 500_000n);
  assert.deepEqual([second.OrderRecorded.decision, second.spent], [0, 500_000n], 'the first allowance covers the next buy');
});

test('testnet fork: a fresh wallet sells, then buys back right away, through SwapRouter02', { timeout: 240_000 }, async (t) => {
  const testnet = liveNetworks.testnet;
  const f = await fork(t, testnet, 'testnet');
  if (!f) return;
  const { send, approvePolicy, swapOrder } = f;

  const version = await approvePolicy(3000);
  await send(testnet.whsk, 'deposit', [], { contractAbi: tokenAbi, value: parseEther('0.05') });
  const sell = await swapOrder(version, 1, parseEther('0.03'), parseEther('0.05'));
  t.diagnostic(summary('sell 0.03 WHSK', sell, 1e18));
  assert.deepEqual([sell.OrderRecorded.decision, sell.WeightChecked.weightBps, guardNames[sell.LivePriceChecked.guard]], [1, 10_000, 'Off']);
  assert.equal(sell.received, sell.quoted);

  const buy = await swapOrder(version, 0, parseEther('0.5'), parseEther('2'));
  t.diagnostic(summary('buy with 0.5 USDT', buy, 1e18));
  assert.equal(buy.OrderRecorded.decision, 0);
  assert.equal(buy.WeightChecked.usdt, sell.received / 10n ** 12n, '18-decimal USDT normalised to micro-USDT');
  assert.equal(buy.spent, parseEther('0.5'));
  assert.equal(buy.received, buy.quoted);
});
