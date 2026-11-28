// Deploys HskStrategyStudioV2 and HskWalletExecutorV3 (decisions from real wallet balances) to HSK testnet with
// the testnet-only key. With --swap it then places one real sell and one real buy:
//   approve a 30% target, wrap 0.02 HSK, sell 0.01 WHSK, approve a 70% target, buy WHSK with 0.5 USDT.
// Every signed transaction is saved before broadcast, so a rerun resumes instead of sending twice.
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  createPublicClient, createWalletClient, decodeEventLog, defineChain, encodeDeployData, encodeFunctionData, http,
  keccak256, parseAbi, parseEther, stringToHex, TransactionReceiptNotFoundError,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { buildLive } from './live-build.mjs';
import { constructorArgs, decisionNames, guardNames, liveNetworks } from './live-config.mjs';

const network = liveNetworks.testnet;
const chain = defineChain({
  id: network.chainId, name: 'HSK Chain Testnet', nativeCurrency: { name: 'Test HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: [network.rpc] } },
  blockExplorers: { default: { name: 'HSK Testnet Explorer', url: network.explorer } },
});
const withSwap = process.argv.includes('--swap');
const walletDir = join(homedir(), '.local', 'share', 'pokki-hsk-testnet');
const manifestPath = new URL('../testnet-live2-deployment.json', import.meta.url);
const transport = http(network.rpc, { retryCount: 1, timeout: 20_000 });
const client = createPublicClient({ chain, transport });
const tokenAbi = parseAbi(['function deposit() payable', 'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)']);
const quoterAbi = parseAbi(['function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)']);
const explorerTx = (hash) => `${network.explorer}/tx/${hash}`;
const explorerAddress = (address) => `${network.explorer}/address/${address}`;
const plain = (args) => Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function findReceipt(hash) {
  try { return await client.getTransactionReceipt({ hash }); }
  catch (error) { if (error instanceof TransactionReceiptNotFoundError) return null; throw error; }
}

let stage = 'configuration';
try {
  if (await client.getChainId() !== chain.id) throw new Error('Unexpected network');
  const { artifacts } = await buildLive();
  const { HskStrategyStudioV2: studioArt, HskWalletExecutorV3: executorArt, HskLiveQuoteReporter: reporterArt } = artifacts;
  const account = privateKeyToAccount((await readFile(join(walletDir, 'deployer.key'), 'utf8')).trim());
  const wallet = createWalletClient({ account, chain, transport });
  const buildHash = keccak256(`${studioArt.bytecode}${executorArt.bytecode.slice(2)}`);
  const journalPath = join(walletDir, `${chain.id}-${account.address}-live2-${buildHash}.json`);
  const journal = (await readJson(journalPath)) ?? {};
  const saveJournal = () => writeFile(journalPath, JSON.stringify(journal), { mode: 0o600 });

  // Signs once, saves the raw transaction, then broadcasts and waits. Reruns reuse the saved transaction.
  async function step(name, request) {
    stage = name;
    if (!journal[name]) {
      if ((await client.getBalance({ address: account.address })) === 0n) throw new Error(`Awaiting test HSK for ${account.address}`);
      const gas = await client.estimateGas({ account, ...request });
      const prepared = await wallet.prepareTransactionRequest({ account, ...request, gas: gas * 13n / 10n });
      const raw = await wallet.signTransaction(prepared);
      journal[name] = { hash: keccak256(raw), raw };
      await saveJournal();
    }
    const { hash, raw } = journal[name];
    let receipt = await findReceipt(hash);
    if (!receipt) {
      try { await client.sendRawTransaction({ serializedTransaction: raw }); }
      catch (error) {
        if (!/already known|known transaction|nonce too low/i.test(error.shortMessage ?? '')) throw error;
      }
      console.log(`${name} ${explorerTx(hash)}`);
      receipt = await client.waitForTransactionReceipt({ hash, confirmations: 2, timeout: 120_000 });
    }
    if (receipt.status !== 'success') throw new Error(`${name} reverted (${hash})`);
    return receipt;
  }
  const read = (address, abi, functionName, args = []) => client.readContract({ address, abi, functionName, args });
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();

  const studioReceipt = await step('deploy studio v2', { data: studioArt.bytecode, value: 0n });
  const studio = studioReceipt.contractAddress;
  if (await client.getCode({ address: studio }) !== studioArt.deployedBytecode) throw new Error('Studio runtime mismatch');
  const args = constructorArgs(network, studio);
  const executorReceipt = await step('deploy executor v3', {
    data: encodeDeployData({ abi: executorArt.abi, bytecode: executorArt.bytecode, args }), value: 0n });
  const executor = executorReceipt.contractAddress;
  stage = 'checking deployed runtime';
  if (await client.getCode({ address: executor }) !== executorArt.deployedBytecode) throw new Error('Executor runtime mismatch');
  const reporter = await read(executor, executorArt.abi, 'reporter');
  if (await client.getCode({ address: reporter }) !== reporterArt.deployedBytecode) throw new Error('Reporter runtime mismatch');
  const wiring = [
    [await read(executor, executorArt.abi, 'studio'), studio], [await read(executor, executorArt.abi, 'router'), network.router],
    [await read(reporter, reporterArt.abi, 'pool'), network.pool], [await read(reporter, reporterArt.abi, 'oracle'), network.oracle],
    [await read(reporter, reporterArt.abi, 'executor'), executor],
  ];
  if (!wiring.every(([a, b]) => same(a, b))) throw new Error('Executor wiring does not match the testnet configuration');

  const [, pool, router, whsk, usdt, fee, oracle, maxDeviationBps, maxOracleAge, maxSlippageBps] = args;
  const manifest = {
    chainId: chain.id, compiler: executorArt.compiler, buildHash, deployer: account.address,
    supersedes: 'testnet-live-deployment.json (HskWalletExecutorV2 on the v1 studio, simulated-portfolio decisions)',
    contracts: {
      HskStrategyStudioV2: { address: studio, sourcePath: studioArt.sourcePath, transactionHash: studioReceipt.transactionHash,
        blockNumber: Number(studioReceipt.blockNumber), contractUrl: explorerAddress(studio), transactionUrl: explorerTx(studioReceipt.transactionHash) },
      HskWalletExecutorV3: { address: executor, sourcePath: executorArt.sourcePath, transactionHash: executorReceipt.transactionHash,
        blockNumber: Number(executorReceipt.blockNumber), contractUrl: explorerAddress(executor), transactionUrl: explorerTx(executorReceipt.transactionHash) },
      HskLiveQuoteReporter: { address: reporter, sourcePath: reporterArt.sourcePath, createdBy: executor, contractUrl: explorerAddress(reporter) },
    },
    executorConstructorArgs: { studio, pool, router, whsk, usdt, fee, oracle, maxDeviationBps, maxOracleAge, maxSlippageBps },
    dashboard: { studio, executor, reporter, whsk, usdt, router, quoter: network.quoter },
  };

  if (withSwap) {
    const policyData = (targetBps) => encodeFunctionData({ abi: studioArt.abi, functionName: 'approve',
      args: [executor, reporter, targetBps, 5_000_000n, 500] });
    async function realSwap(label, side, amountIn) {
      const [tokenIn, tokenOut] = side === 0 ? [usdt, whsk] : [whsk, usdt];
      const { version } = (await read(studio, studioArt.abi, 'state', [account.address]))[0];
      const approval = await step(`approve ${label}`, { to: tokenIn, data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [executor, amountIn] }) });
      stage = `checking ${label}`;
      const key = `params ${label}`;
      if (!journal[key]) {
        const [decision,, , quote] = await read(executor, executorArt.abi, 'previewDecision', [account.address, side, amountIn]);
        if (decision !== side) throw new Error(`${label}: policy decision is ${decisionNames[decision]}, not ${decisionNames[side]}`);
        const { result: [quoted] } = await client.simulateContract({ account, address: network.quoter, abi: quoterAbi,
          functionName: 'quoteExactInputSingle', args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }] });
        journal[key] = { minOut: String(quoted * 995n / 1000n), deadline: String(BigInt(Math.floor(Date.now() / 1000)) + 900n),
          dexPrice: String(quote.dexPrice) };
        await saveJournal();
      }
      const orderId = keccak256(stringToHex(`pokki-lounge live2 testnet ${label} ${executor}`));
      const swapArgs = [version, orderId, side, amountIn, BigInt(journal[key].minOut), BigInt(journal[key].deadline)];
      const receipt = await step(label, { to: executor, data: encodeFunctionData({ abi: executorArt.abi, functionName: 'swapOrder', args: swapArgs }) });
      const decoded = Object.fromEntries(receipt.logs.flatMap((log) => {
        try { const { eventName, args: eventArgs } = decodeEventLog({ abi: [...executorArt.abi, ...studioArt.abi], ...log }); return [[eventName, plain(eventArgs)]]; }
        catch { return []; }
      }));
      if (!decoded.SwapExecuted) throw new Error(`${label} did not swap: ${decisionNames[Number(decoded.OrderRecorded?.decision)]}`);
      return { approveToken: explorerTx(approval.transactionHash), swapOrder: explorerTx(receipt.transactionHash),
        transactionHash: receipt.transactionHash, gasUsed: Number(receipt.gasUsed), decision: decisionNames[Number(decoded.OrderRecorded.decision)],
        guard: guardNames[Number(decoded.LivePriceChecked.guard)], events: decoded };
    }

    const policy30 = await step('approve policy 30%', { to: studio, data: policyData(3000) });
    const wrap = await step('wrap 0.02 HSK', { to: whsk, value: parseEther('0.02'), data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }) });
    const sell = await realSwap('sell 0.01 WHSK', 1, parseEther('0.01'));
    const policy70 = await step('approve policy 70%', { to: studio, data: policyData(7000) });
    const buy = await realSwap('buy with 0.5 USDT', 0, parseEther('0.5'));
    const finalBalances = await Promise.all([whsk, usdt].map((token) => read(token, tokenAbi, 'balanceOf', [account.address])));
    manifest.swapDemo = {
      owner: account.address, orderCapMicroUsdt: 5_000_000,
      setup: { approvePolicy30: explorerTx(policy30.transactionHash), wrapHsk: explorerTx(wrap.transactionHash),
        approvePolicy70: explorerTx(policy70.transactionHash) },
      sell, buy, ownerBalancesAfter: { whsk: finalBalances[0].toString(), usdt: finalBalances[1].toString() },
    };
  }

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));
} catch (error) {
  const message = error.message?.startsWith('Awaiting test HSK') ? error.message : `${stage}: ${error.shortMessage ?? error.message}`;
  console.error(message);
  process.exitCode = 1;
}
