import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createTestClient, createWalletClient, decodeEventLog, http } from 'viem';
import { foundry } from 'viem/chains';

test('HSK Strategy Studio runs the approved policy on an EVM', { timeout: 30_000 }, async (t) => {
  const compile = new URL('../scripts/compile.mjs', import.meta.url);
  execFileSync(process.execPath, [fileURLToPath(compile)], { stdio: 'inherit' });
  execFileSync(process.execPath, [fileURLToPath(compile), '--wallet-executor'], { stdio: 'inherit' });
  const artifact = JSON.parse(await readFile(new URL('../build/HskStrategyStudio.json', import.meta.url), 'utf8'));
  const executor = JSON.parse(await readFile(new URL('../build/HskWalletExecutor.json', import.meta.url), 'utf8'));

  const reservation = createServer();
  await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  const binary = fileURLToPath(new URL('../node_modules/@foundry-rs/anvil/bin.mjs', import.meta.url));
  const processAnvil = spawn(process.execPath, [binary, '--host', '127.0.0.1', '--port', String(port), '--silent']);
  t.after(() => processAnvil.kill('SIGTERM'));
  const transport = http(`http://127.0.0.1:${port}`, { retryCount: 0 });
  const pub = createPublicClient({ chain: foundry, transport, cacheTime: 0 });
  const wallet = createWalletClient({ chain: foundry, transport });
  const clock = createTestClient({ mode: 'anvil', chain: foundry, transport });
  let accounts;
  for (let i = 0; i < 30 && !accounts; i++) {
    try { accounts = await wallet.getAddresses(); } catch { await delay(100); }
  }
  assert.ok(accounts, 'local Anvil started');
  const [owner, reporter, agent, stranger, secondOwner] = accounts;

  const hash = await wallet.deployContract({ account: owner, abi: artifact.abi, bytecode: artifact.bytecode });
  const { contractAddress: address, status } = await pub.waitForTransactionReceipt({ hash, pollingInterval: 25 });
  assert.equal(status, 'success');
  assert.equal(await pub.getCode({ address }), artifact.deployedBytecode);
  const contract = { address, abi: artifact.abi };

  const state = (user = owner) => pub.readContract({ ...contract, functionName: 'state', args: [user] });
  async function send(account, functionName, args = []) {
    const { request } = await pub.simulateContract({ ...contract, account, functionName, args });
    const tx = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash: tx, pollingInterval: 25 });
    assert.equal(receipt.status, 'success');
    const [event] = receipt.logs.map((log) => decodeEventLog({ abi: artifact.abi, ...log }));
    return event;
  }

  async function report(user, version, price = 100_000n, change = 0, age = 0n) {
    await clock.increaseTime({ seconds: 2 });
    await clock.mine({ blocks: 1 });
    const { timestamp } = await pub.getBlock({ blockTag: 'latest' });
    const quote = await send(reporter, 'reportQuote', [user, version, price, change, timestamp - age]);
    return quote.args.quoteId;
  }

  async function outcome(user, version, quoteId, amount = 0n) {
    const event = await send(agent, 'evaluate', [user, version, quoteId, amount]);
    assert.equal(event.eventName, 'DecisionRecorded');
    return event.args;
  }

  await t.test('approval scopes the agent, oracle and workspace', async () => {
    await assert.rejects(send(owner, 'approve', [agent, agent, 3000, 5_000_000n, 500]), /InvalidPolicy/);
    assert.equal((await send(owner, 'approve', [agent, reporter, 3000, 5_000_000n, 500])).args.version, 1n);
    assert.equal((await state(secondOwner))[0].active, false);
    const { timestamp } = await pub.getBlock({ blockTag: 'latest' });
    await assert.rejects(send(agent, 'reportQuote', [owner, 1n, 100_000n, 0, timestamp]), /Unauthorized/);
    await assert.rejects(send(reporter, 'reportQuote', [owner, 1n, 100_000n, 0, timestamp + 60n]), /InvalidQuote/);
    await assert.rejects(send(stranger, 'pause'), /InactivePolicy/);
  });

  await t.test('a fresh quote sells only up to the approved amount and can be consumed once', async () => {
    const id = await report(owner, 1n);
    await assert.rejects(send(stranger, 'evaluate', [owner, 1n, id, 0n]), /Unauthorized/);
    const d = await outcome(owner, 1n, id);
    assert.deepEqual([d.decision, d.amount, d.fee], [1, 5_000_000n, 15_000n]);
    assert.deepEqual((await state())[1], { whsk: 330n * 10n ** 18n, cash: 66_985_000n, turnover: 5_000_000n });
    await assert.rejects(send(agent, 'evaluate', [owner, 1n, id, 0n]), /QuoteUnavailable/);
  });

  await t.test('over-cap, expired, in-range and crash scenarios leave holdings unchanged', async () => {
    const before = (await state())[1];
    assert.equal((await outcome(owner, 1n, await report(owner, 1n), 6_000_000n)).decision, 5);
    const stale = await report(owner, 1n);
    await clock.increaseTime({ seconds: 100 });
    await clock.mine({ blocks: 1 });
    assert.equal((await outcome(owner, 1n, stale)).decision, 4);
    assert.equal((await outcome(owner, 1n, await report(owner, 1n))).decision, 2);
    assert.equal((await outcome(owner, 1n, await report(owner, 1n, 40_000n, -6000))).decision, 3);
    assert.deepEqual((await state())[1], before);
  });

  await t.test('pause takes effect immediately and a new approval invalidates old quotes', async () => {
    const id = await report(owner, 1n, 40_000n);
    assert.equal((await send(owner, 'pause')).eventName, 'Paused');
    await assert.rejects(send(agent, 'evaluate', [owner, 1n, id, 0n]), /InactivePolicy/);
    await send(owner, 'approve', [agent, reporter, 3000, 5_000_000n, 500]);
    await assert.rejects(send(agent, 'evaluate', [owner, 1n, id, 0n]), /WrongVersion/);
    await assert.rejects(send(agent, 'evaluate', [owner, 2n, id, 0n]), /QuoteUnavailable/);
    const buy = await outcome(owner, 2n, await report(owner, 2n, 40_000n));
    assert.deepEqual([buy.decision, buy.amount], [0, 5_000_000n]);
    assert.equal((await state())[1].turnover, 10_000_000n);
  });

  await t.test('approving again cannot bypass the cumulative 20 USDT cap', async () => {
    await send(secondOwner, 'approve', [agent, reporter, 9500, 20_000_000n, 500]);
    const d = await outcome(secondOwner, 1n, await report(secondOwner, 1n));
    assert.deepEqual([d.decision, d.amount], [0, 20_000_000n]);
    await send(secondOwner, 'approve', [agent, reporter, 500, 20_000_000n, 500]);
    assert.equal((await outcome(secondOwner, 2n, await report(secondOwner, 2n))).decision, 6);
    assert.equal((await state(secondOwner))[1].turnover, 20_000_000n);
  });

  await t.test('a wallet-signed order pins its side, time, workspace and unique ID', async () => {
    const tx = await wallet.deployContract({ account: stranger, abi: executor.abi, bytecode: executor.bytecode, args: [address] });
    const { contractAddress } = await pub.waitForTransactionReceipt({ hash: tx, pollingInterval: 25 });
    const gateway = { address: contractAddress, abi: [...executor.abi, ...artifact.abi.filter((item) => item.type === 'error')] };
    const reporterAddress = await pub.readContract({ ...gateway, functionName: 'reporter' });
    await send(stranger, 'approve', [contractAddress, reporterAddress, 3000, 5_000_000n, 500]);
    const { timestamp } = await pub.getBlock({ blockTag: 'latest' });
    const id = (n) => `0x${n.toString(16).padStart(64, '0')}`;
    const order = (account, args) => pub.simulateContract({ ...gateway, account, functionName: 'order', args });
    const first = [1n, id(1), 1, 1_000_000n, timestamp + 90n];
    await assert.rejects(order(owner, [2n, ...first.slice(1)]), /Unauthorized/);
    await assert.rejects(order(stranger, [1n, id(2), 0, 1_000_000n, timestamp + 90n]), /WrongSide/);
    await assert.rejects(order(stranger, [1n, id(3), 1, 1_000_000n, timestamp - 1n]), /ExpiredOrder/);
    assert.equal((await state(stranger))[2].id, 0n);
    const { request } = await order(stranger, first);
    const written = await wallet.writeContract(request);
    const receipt = await pub.waitForTransactionReceipt({ hash: written, pollingInterval: 25 });
    const event = decodeEventLog({ ...receipt.logs.at(-1), abi: executor.abi });
    assert.equal(receipt.status, 'success');
    assert.deepEqual([event.eventName, event.args.side, event.args.decision, event.args.amount], ['OrderRecorded', 1, 1, 1_000_000n]);
    await assert.rejects(order(stranger, first), /AlreadyHandled/);
    assert.equal((await state(stranger))[1].turnover, 1_000_000n);
  });
});
