import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, defineChain, encodeDeployData, http, keccak256, TransactionReceiptNotFoundError } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const chain = defineChain({
  id: 133,
  name: 'HSK Chain Testnet',
  nativeCurrency: { name: 'Test HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hskchain.net'] } },
  blockExplorers: { default: { name: 'HSK Testnet Explorer', url: 'https://testnet-explorer.hskchain.net' } },
});

const walletDir = join(homedir(), '.local', 'share', 'pokki-hsk-testnet');
const walletExecutor = process.argv.includes('--wallet-executor');
const artifact = new URL(`../build/${walletExecutor ? 'HskWalletExecutor' : 'HskStrategyStudio'}.json`, import.meta.url);
const studioManifest = new URL('../testnet-deployment.json', import.meta.url);
const manifest = walletExecutor ? new URL('../testnet-wallet-executor.json', import.meta.url) : studioManifest;
const transport = http(chain.rpcUrls.default.http[0], { retryCount: 1, timeout: 12_000 });
const client = createPublicClient({ chain, transport });

async function readJsonIfExists(path) {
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
  const { abi, bytecode, deployedBytecode, compiler, sourcePath, contractName } = JSON.parse(await readFile(artifact, 'utf8'));
  const studio = walletExecutor ? (await readJsonIfExists(studioManifest)) : null;
  if (walletExecutor && studio?.chainId !== chain.id) throw new Error('Studio testnet manifest required');
  const data = walletExecutor ? encodeDeployData({ abi, bytecode, args: [studio.address] }) : bytecode;
  const buildHash = keccak256(data);
  const account = privateKeyToAccount((await readFile(join(walletDir, 'deployer.key'), 'utf8')).trim());
  const wallet = createWalletClient({ account, chain, transport });
  const record = join(walletDir, `${chain.id}-${account.address}-${buildHash}.json`);
  let pending = await readJsonIfExists(record);

  if (!pending) {
    stage = 'checking test HSK balance';
    if ((await client.getBalance({ address: account.address })) === 0n) {
      throw new Error(`Awaiting test HSK for ${account.address}`);
    }
    stage = 'simulating and signing deployment';
    const estimatedGas = await client.estimateGas({ account, data, value: 0n });
    const request = await wallet.prepareTransactionRequest({ account, data, value: 0n, gas: estimatedGas * 12n / 10n });
    const raw = await wallet.signTransaction(request);
    pending = { hash: keccak256(raw), raw };
    try { await writeFile(record, JSON.stringify(pending), { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      pending = await readJsonIfExists(record);
    }
  }

  stage = 'finding existing receipt';
  let receipt = await findReceipt(pending.hash);
  if (!receipt) {
    stage = 'broadcasting saved testnet transaction';
    try { await client.sendRawTransaction({ serializedTransaction: pending.raw }); }
    catch (error) {
      const detail = error.shortMessage ?? '';
      if (!/already known|known transaction|nonce too low/i.test(detail)) {
        receipt = await findReceipt(pending.hash);
        if (!receipt) throw error;
      }
    }
    console.log(`Testnet transaction ${pending.hash}`);
    stage = 'waiting for testnet confirmation';
    receipt ??= await client.waitForTransactionReceipt({ hash: pending.hash, confirmations: 2, timeout: 60_000 });
  }

  stage = 'checking deployed runtime';
  const address = receipt.contractAddress;
  if (receipt.status !== 'success' || !address) throw new Error('Contract creation reverted');
  const code = await client.getCode({ address });
  if (code !== deployedBytecode) throw new Error('Deployed runtime does not match the compiled contract');
  let reporter;
  if (walletExecutor) {
    const target = await client.readContract({ address, abi, functionName: 'studio' });
    if (target.toLowerCase() !== studio.address.toLowerCase()) throw new Error('Executor targets a different studio');
    reporter = await client.readContract({ address, abi, functionName: 'reporter' });
    if (!await client.getCode({ address: reporter })) throw new Error('Executor reporter has no code');
  } else {
    const limit = await client.readContract({ address, abi, functionName: 'TOTAL_TURNOVER_LIMIT' });
    if (limit !== 20_000_000n) throw new Error('Deployed policy call returned an unexpected result');
  }

  const explorer = chain.blockExplorers.default.url;
  const result = { chainId: chain.id, contractName, sourcePath, compiler, address, deployer: account.address,
    ...(walletExecutor ? { studio: studio.address, reporter } : {}),
    transactionHash: pending.hash, blockNumber: Number(receipt.blockNumber), buildHash,
    contractUrl: `${explorer}/address/${address}`, transactionUrl: `${explorer}/tx/${pending.hash}` };
  await writeFile(manifest, JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  const message = stage === 'checking test HSK balance' && error.message.startsWith('Awaiting test HSK')
    ? error.message : `${stage}: ${error.name}`;
  console.error(message);
  process.exitCode = 1;
}
