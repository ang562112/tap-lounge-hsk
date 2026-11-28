// Deploys HskWalletExecutorV2 (live HSKSwap price + real swaps) to HSK testnet with the testnet-only key, then,
// with --swap, places one small real swap: wrap 0.01 HSK, approve, and sell it through swapOrder.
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
const manifestPath = new URL('../testnet-live-deployment.json', import.meta.url);
const transport = http(network.rpc, { retryCount: 1, timeout: 20_000 });
const client = createPublicClient({ chain, transport });
const tokenAbi = parseAbi(['function deposit() payable', 'function approve(address spender, uint256 amount) returns (bool)',
  'function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)']);
const quoterAbi = parseAbi(['function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96)) returns (uint256 amountOut, uint160, uint32, uint256)']);
const swapAmount = parseEther('0.01');
const explorerTx = (hash) => `${network.explorer}/tx/${hash}`;
const explorerAddress = (address) => `${network.explorer}/address/${address}`;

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
  const { HskWalletExecutorV2: executorArt, HskLiveQuoteReporter: reporterArt } = artifacts;
  const args = constructorArgs(network);
  const deployData = encodeDeployData({ abi: executorArt.abi, bytecode: executorArt.bytecode, args });
  const buildHash = keccak256(deployData);
  const account = privateKeyToAccount((await readFile(join(walletDir, 'deployer.key'), 'utf8')).trim());
  const wallet = createWalletClient({ account, chain, transport });
  const journalPath = join(walletDir, `${chain.id}-${account.address}-live-v2-${buildHash}.json`);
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

  const deployed = await step('deploy executor', { data: deployData, value: 0n });
  stage = 'checking deployed runtime';
  const executor = deployed.contractAddress;
  if (await client.getCode({ address: executor }) !== executorArt.deployedBytecode) throw new Error('Executor runtime mismatch');
  const read = (address, abi, functionName, fnArgs = []) => client.readContract({ address, abi, functionName, args: fnArgs });
  const reporter = await read(executor, executorArt.abi, 'reporter');
  if (await client.getCode({ address: reporter }) !== reporterArt.deployedBytecode) throw new Error('Reporter runtime mismatch');
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const wiring = [
    [await read(executor, executorArt.abi, 'studio'), network.studio], [await read(executor, executorArt.abi, 'router'), network.router],
    [await read(reporter, reporterArt.abi, 'pool'), network.pool], [await read(reporter, reporterArt.abi, 'oracle'), network.oracle],
    [await read(reporter, reporterArt.abi, 'executor'), executor],
  ];
  if (!wiring.every(([a, b]) => same(a, b))) throw new Error('Executor wiring does not match the testnet configuration');
  const quote = await read(executor, executorArt.abi, 'previewQuote');

  const [studio, pool, router, whsk, usdt, fee, oracle, maxDeviationBps, maxOracleAge, maxSlippageBps] = args;
  const manifest = {
    chainId: chain.id, compiler: executorArt.compiler, buildHash, deployer: account.address,
    contracts: {
      HskWalletExecutorV2: { address: executor, sourcePath: executorArt.sourcePath, transactionHash: deployed.transactionHash,
        blockNumber: Number(deployed.blockNumber), contractUrl: explorerAddress(executor), transactionUrl: explorerTx(deployed.transactionHash) },
      HskLiveQuoteReporter: { address: reporter, sourcePath: reporterArt.sourcePath, createdBy: executor, contractUrl: explorerAddress(reporter) },
    },
    constructorArgs: { studio, pool, router, whsk, usdt, fee, oracle, maxDeviationBps, maxOracleAge, maxSlippageBps },
    dashboard: { studio, executor, reporter },
    quoteAtDeploy: { dexPriceMicroUsdt: Number(quote.dexPrice), hourChangeBps: quote.hourChangeBps, twapAvailable: quote.twapAvailable,
      guard: guardNames[quote.guard] },
  };

  if (withSwap) {
    const studioAbi = parseAbi([
      'struct Policy { address agent; address reporter; uint64 version; uint16 targetBps; uint16 crashBps; uint64 orderCap; bool active; }',
      'struct Portfolio { uint256 whsk; uint64 cash; uint64 turnover; }',
      'struct Quote { uint64 id; uint64 version; uint64 observedAt; uint64 price; int32 hourChangeBps; }',
      'function state(address owner) view returns (Policy policy, Portfolio portfolio, Quote quote, uint64 lastDecisionQuote)',
      'function approve(address agent, address reporter, uint16 targetBps, uint64 orderCap, uint16 crashBps) returns (uint64)',
    ]);
    const policy = await step('approve policy', { to: studio, data: encodeFunctionData({ abi: studioAbi, functionName: 'approve',
      args: [executor, reporter, 3000, 5_000_000n, 500] }) });
    const { version } = (await read(studio, studioAbi, 'state', [account.address]))[0];
    const wrap = await step('wrap 0.01 HSK', { to: whsk, value: swapAmount, data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }) });
    const allow = await step('approve WHSK', { to: whsk, data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [executor, swapAmount] }) });
    stage = 'quoting swap';
    const orderId = keccak256(stringToHex(`pokki-lounge live v2 testnet swap ${executor}`));
    let minOut = journal.minOut ? BigInt(journal.minOut) : null;
    if (minOut === null) {
      const { result: [quoted] } = await client.simulateContract({ account, address: network.quoter, abi: quoterAbi,
        functionName: 'quoteExactInputSingle', args: [{ tokenIn: whsk, tokenOut: usdt, amountIn: swapAmount, fee, sqrtPriceLimitX96: 0n }] });
      minOut = quoted * 995n / 1000n;
      journal.minOut = String(minOut);
      journal.deadline = String(BigInt(Math.floor(Date.now() / 1000)) + 900n);
      await saveJournal();
    }
    const swapArgs = [version, orderId, 1, swapAmount, minOut, BigInt(journal.deadline)];
    const swap = await step('swapOrder sell 0.01 WHSK', { to: executor,
      data: encodeFunctionData({ abi: executorArt.abi, functionName: 'swapOrder', args: swapArgs }) });
    const decoded = Object.fromEntries(swap.logs.flatMap((log) => {
      try {
        const { eventName, args: eventArgs } = decodeEventLog({ abi: executorArt.abi, ...log });
        return [[eventName, Object.fromEntries(Object.entries(eventArgs).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]))]];
      } catch { return []; }
    }));
    const executorBalances = await Promise.all([whsk, usdt].map((token) => read(token, tokenAbi, 'balanceOf', [executor])));
    if (executorBalances.some((value) => value !== 0n)) throw new Error('Executor kept tokens after the swap');
    manifest.swapDemo = {
      owner: account.address, policyVersion: Number(version), targetBps: 3000, orderCapMicroUsdt: 5_000_000,
      transactions: {
        approvePolicy: explorerTx(policy.transactionHash), wrapHsk: explorerTx(wrap.transactionHash),
        approveWhsk: explorerTx(allow.transactionHash), swapOrder: explorerTx(swap.transactionHash),
      },
      swapTransactionHash: swap.transactionHash, swapGasUsed: Number(swap.gasUsed),
      decision: decisionNames[Number(decoded.OrderRecorded?.decision)], events: decoded,
    };
  }

  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));
} catch (error) {
  const message = error.message?.startsWith('Awaiting test HSK') ? error.message : `${stage}: ${error.shortMessage ?? error.message}`;
  console.error(message);
  process.exitCode = 1;
}
