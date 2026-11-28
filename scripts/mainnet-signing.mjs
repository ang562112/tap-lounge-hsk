import httpServer from 'node:http';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
  createPublicClient, defineChain, encodeDeployData, formatEther, http,
  isAddress, TransactionNotFoundError, TransactionReceiptNotFoundError,
} from 'viem';
import { buildLive } from './live-build.mjs';
import { constructorArgs, liveNetworks } from './live-config.mjs';

// `--live` serves the live page on port 4269: HskStrategyStudioV3 (the owner picks the side; caps, crash rule and
// real balances are checked), then HskWalletExecutorV4 (live HSKSwap price, APRO guard, real swaps) wired to it. It records to
// mainnet-live-deployment.json. Without the flag, this is the unchanged v1 page on port 4268.
const live = process.argv.includes('--live');
const t = (ko, en) => (live ? en : ko);
const port = live ? 4269 : 4268;
const host = `127.0.0.1:${port}`;
const localHosts = new Set([host, `localhost:${port}`]);
const explorer = 'https://hsk.blockscout.com';
const chain = defineChain({
  id: 177, name: 'HSKChain', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://mainnet.hsk.xyz'] } },
  blockExplorers: { default: { name: 'HSK Blockscout', url: explorer } },
});
// HSK_SIGNING_RPC and HSK_SIGNING_MANIFEST (live mode only) let you rehearse on a local mainnet fork.
const rehearsal = live && process.env.HSK_SIGNING_RPC;
// A rehearsal must never write fork addresses into the real mainnet manifest.
if (rehearsal && !process.env.HSK_SIGNING_MANIFEST) {
  throw new Error('HSK_SIGNING_RPC is set (rehearsal) but HSK_SIGNING_MANIFEST is not. Unset HSK_SIGNING_RPC for the real mainnet deploy, or set HSK_SIGNING_MANIFEST to a scratch file.');
}
const client = createPublicClient({ chain, transport: http(rehearsal || 'https://mainnet.hskchain.net', { timeout: 9500, retryCount: 1 }), cacheTime: 0 });
const path = rehearsal && process.env.HSK_SIGNING_MANIFEST ? new URL(`file://${process.env.HSK_SIGNING_MANIFEST}`)
  : new URL(live ? '../mainnet-live-deployment.json' : '../mainnet-deployment.json', import.meta.url);
if (rehearsal) console.log(`Rehearsal against ${rehearsal}, recording to ${path.pathname}`);
const artifacts = live ? (await buildLive()).artifacts
  : Object.fromEntries(await Promise.all(['HskStrategyStudio', 'HskWalletExecutor'].map(async (name) => [
    name, JSON.parse(await readFile(new URL(`../build/${name}.json`, import.meta.url), 'utf8')),
  ])));
const steps = live ? ['HskStrategyStudioV3', 'HskWalletExecutorV4'] : ['HskStrategyStudio', 'HskWalletExecutor'];
const liveConfig = liveNetworks.mainnet;
const rpcUnavailable = t('메인넷 RPC가 잠시 응답하지 않았어요. 거래 해시가 있으면 다시 조회하세요.',
  'The mainnet RPC did not answer. If you have a transaction hash, check again in a moment.');
const hashPattern = /^0x[\da-f]{64}$/i;
function equalAddress(a, b) { return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase(); }
const equal = equalAddress;
const chainOkay = await client.getChainId() === chain.id;
if (!chainOkay) throw new Error('HSK mainnet chain ID mismatch');

let state;
try { state = JSON.parse(await readFile(path, 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') throw e; state = { chainId: chain.id, contracts: {} }; }
if (state.chainId !== chain.id) throw new Error('Deployment manifest belongs to a different chain');

const headers = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};
const publicConfig = { chainId: '0xb1', chainName: chain.name, nativeCurrency: chain.nativeCurrency,
  rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: [explorer] };
const argNames = ['studio', 'pool', 'router', 'whsk', 'usdt', 'fee', 'oracle', 'maxDeviationBps', 'maxOracleAge', 'maxSlippageBps'];
// Executor constructor arguments; the studio is the HskStrategyStudioV3 confirmed in step 1.
const executorArgs = () => constructorArgs(liveConfig, state.contracts.HskStrategyStudioV3?.address ?? 'set by step 1');
const publicArgs = () => Object.fromEntries(argNames.map((name, i) => [name, executorArgs()[i]]));
const reject = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };

async function save(nextState) {
  const temp = new URL(`.mainnet-${randomUUID()}.tmp`, path);
  await writeFile(temp, JSON.stringify(nextState, null, 2) + '\n');
  await rename(temp, path);
  state = nextState;
}

function getStep(name) {
  if (!steps.includes(name)) reject(t('배포 순서를 확인해 주세요.', 'Check the deployment step.'));
  const artifact = artifacts[name];
  if (live) {
    if (name === steps[0]) return { artifact, data: artifact.bytecode, anyDeployer: true };
    const studio = state.contracts.HskStrategyStudioV3;
    if (!studio) reject('Confirm the studio deployment first.', 409);
    return { artifact, data: encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: executorArgs() }), studio, anyDeployer: true };
  }
  const studio = state.contracts.HskStrategyStudio;
  if (name === 'HskWalletExecutor' && !studio) reject('전략 계약의 배포 확인이 먼저예요.', 409);
  const data = name === 'HskWalletExecutor'
    ? encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode, args: [studio.address] }) : artifact.bytecode;
  return { artifact, data, studio };
}

function checkAddress(value) {
  if (typeof value !== 'string' || !isAddress(value, { strict: false })) reject(t('유효한 지갑 주소가 필요합니다.', 'A valid wallet address is required.'));
  return value.toLowerCase();
}

async function prepare({ address, step }) {
  const from = checkAddress(address);
  const busy = t('이미 서명 중이거나 확인된 거래가 있어요.', 'A deployment is already being signed or confirmed.');
  if (state.contracts[step] || state.pending || state.signing) reject(busy, 409);
  const { data, studio, anyDeployer } = getStep(step);
  if (studio && !anyDeployer && !equal(studio.deployer, from)) reject('첫 번째 계약을 배포한 지갑에 연결해 주세요.', 409);
  const balance = await client.getBalance({ address: from });
  if (balance === 0n) reject(t('이 지갑에 메인넷 가스용 HSK가 필요합니다.', 'This wallet needs mainnet HSK for gas.'), 409);
  const [gasPrice, gas, nextNonce] = await Promise.all([
    client.getGasPrice(), client.estimateGas({ account: from, data, value: 0n }),
    client.getTransactionCount({ address: from, blockTag: 'pending' }),
  ]);
  if (balance <= gas * gasPrice) reject(t('이 지갑의 메인넷 HSK 잔액이 부족합니다.', 'This wallet does not have enough mainnet HSK.'), 409);
  if (state.contracts[step] || state.pending || state.signing) reject(busy, 409);
  const retry = state.retry;
  const nonce = retry?.step === step && equal(retry.from, from) ? retry.nonce : nextNonce;
  if (nonce !== nextNonce) reject(t('지갑의 거래 순서가 바뀌었어요. 최근 거래부터 확인해 주세요.', 'The wallet nonce changed. Check the latest wallet activity first.'), 409);
  const id = randomUUID();
  await save({ ...state, signing: { id, step, from, nonce }, retry: undefined });
  return { id, transaction: { from, data, value: '0x0', nonce: `0x${nonce.toString(16)}` }, estimatedExecutionHsk: formatEther(gas * gasPrice) };
}

function matches(tx, from, data) {
  return tx.to === null && equal(tx.from, from) && equal(tx.input, data) && tx.value === 0n;
}

async function retrySigning(id) {
  const attempt = state.signing;
  if (!attempt || attempt.id !== id || state.pending) reject(t('이미 배포 거래를 확인 중이에요.', 'The deployment transaction is already being checked.'), 409);
  const { from, step } = attempt;
  const { data } = getStep(step);
  const response = await fetch(`${explorer}/api/v2/addresses/${from}/transactions?filter=from`, { signal: AbortSignal.timeout(9000) });
  if (!response.ok) reject(t('탐색기에서 최근 거래를 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.', 'Could not read recent transactions from the explorer. Try again shortly.'), 502);
  const { items } = await response.json();
  if (!Array.isArray(items)) reject(t('탐색기에서 최근 거래를 확인하지 못했어요.', 'Could not read recent transactions from the explorer.'), 502);
  for (const item of items) {
    if (item.to != null || !hashPattern.test(item.hash) || (attempt.nonce != null && Number(item.nonce) !== attempt.nonce)) continue;
    const tx = await client.getTransaction({ hash: item.hash });
    if (!matches(tx, from, data)) continue;
    await save({ ...state, signing: undefined, pending: { ...attempt, hash: item.hash } });
    return { resumed: true };
  }
  const [mined, pending] = await Promise.all(['latest', 'pending'].map((blockTag) => client.getTransactionCount({ address: from, blockTag })));
  if (mined !== pending || (attempt.nonce != null && attempt.nonce !== mined)) {
    reject(t('이 지갑에서 처리 중이거나 새로 보낸 거래가 있어요. 지갑의 최근 거래를 먼저 확인해 주세요.', 'This wallet has a pending or newer transaction. Check its recent activity first.'), 409);
  }
  // Keep the same nonce so that reopening the same approval cannot deploy twice.
  await save({ ...state, signing: undefined, retry: { step, from, nonce: mined } });
  return { resumed: false };
}

async function settle({ step, hash, from }) {
  if (!hashPattern.test(hash)) reject(t('0x로 시작하는 거래 해시가 필요합니다.', 'A transaction hash starting with 0x is required.'));
  const { artifact, data, studio } = getStep(step);
  let transaction;
  try { transaction = await client.getTransaction({ hash }); }
  catch (e) { if (e instanceof TransactionNotFoundError) return; throw e; }
  if (!matches(transaction, from, data)) {
    const { id, nonce } = state.pending;
    await save({ ...state, signing: { id: id || randomUUID(), step, from, nonce }, pending: undefined });
    reject(t('이 거래는 준비된 메인넷 배포와 일치하지 않습니다.', 'This transaction does not match the prepared mainnet deployment.'), 409);
  }
  let receipt;
  try { receipt = await client.getTransactionReceipt({ hash }); }
  catch (e) { if (e instanceof TransactionReceiptNotFoundError) return; throw e; }
  if (receipt.status !== 'success' || !receipt.contractAddress) {
    await save({ ...state, failed: { step, hash }, pending: undefined });
    return;
  }
  const address = receipt.contractAddress;
  if (!equal(await client.getCode({ address }), artifact.deployedBytecode)) reject(t('배포된 코드와 준비한 빌드가 일치하지 않습니다.', 'The deployed code does not match the prepared build.'), 409);
  let reporter;
  if (live && step === steps[1]) {
    reporter = await checkLiveDeployment(address, artifact, studio.address);
  } else if (step === steps[0]) {
    if (await client.readContract({ address, abi: artifact.abi, functionName: 'TOTAL_TURNOVER_LIMIT' }) !== 20_000_000n) {
      reject(t('배포된 전략 계약의 응답을 확인하지 못했습니다.', 'The deployed studio did not answer as expected.'), 409);
    }
  } else {
    const target = await client.readContract({ address, abi: artifact.abi, functionName: 'studio' });
    reporter = await client.readContract({ address, abi: artifact.abi, functionName: 'reporter' });
    if (!equal(target, studio.address) || !await client.getCode({ address: reporter })) reject('전략 계약 연결을 확인하지 못했습니다.', 409);
  }

  const record = { address, transactionHash: hash, deployer: from, blockNumber: Number(receipt.blockNumber),
    ...(reporter ? { studio: studio.address, reporter } : {}),
    ...(live && reporter ? { constructorArgs: publicArgs() } : {}),
    contractUrl: `${explorer}/address/${address}?tab=contract`, transactionUrl: `${explorer}/tx/${hash}` };
  const extra = live && reporter
    ? { HskLiveQuoteReporter: { address: reporter, createdBy: address, contractUrl: `${explorer}/address/${reporter}?tab=contract` } } : {};
  await save({ ...state, contracts: { ...state.contracts, [step]: record, ...extra }, pending: undefined, failed: undefined });
  console.log('Verified on HSK mainnet', step, address, hash);
}

// Checks the executor wiring and the reporter it created against the mainnet constructor arguments.
async function checkLiveDeployment(address, artifact, studioAddress) {
  const reporterArt = artifacts.HskLiveQuoteReporter;
  const read = (target, abi, functionName) => client.readContract({ address: target, abi, functionName });
  const reporter = await read(address, artifact.abi, 'reporter');
  const wiring = [
    [await read(address, artifact.abi, 'studio'), studioAddress], [await read(address, artifact.abi, 'router'), liveConfig.router],
    [await read(address, artifact.abi, 'whsk'), liveConfig.whsk], [await read(address, artifact.abi, 'usdt'), liveConfig.usdt],
    [await read(reporter, reporterArt.abi, 'pool'), liveConfig.pool], [await read(reporter, reporterArt.abi, 'oracle'), liveConfig.oracle],
    [await read(reporter, reporterArt.abi, 'executor'), address],
  ];
  if (!equal(await client.getCode({ address: reporter }), reporterArt.deployedBytecode) || !wiring.every(([a, b]) => equal(a, b))) {
    reject('The executor or its price reporter is not wired to the mainnet pool, router and APRO feed.', 409);
  }
  return reporter;
}

const assets = {
  '/': [live ? 'mainnet-signing-live.html' : 'mainnet-signing.html', 'text/html; charset=utf-8'],
  '/app.js': ['mainnet-signing-ui.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['mainnet-signing.css', 'text/css; charset=utf-8'],
};
const send = (res, status, body) => { res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
let operation;
const exclusive = async (fn) => {
  const previous = operation || Promise.resolve();
  operation = previous.catch(() => {}).then(fn);
  return operation;
};

httpServer.createServer(async (req, res) => {
  try {
    const requestHost = req.headers.host;
    if (!localHosts.has(requestHost)) return send(res, 403, { error: t('로컬 배포 페이지에서 열어 주세요.', 'Open the local deployment page.') });
    const origin = `http://${requestHost}`;
    const url = new URL(req.url, origin);
    if (req.method === 'GET' && Object.hasOwn(assets, url.pathname)) {
      const [file, contentType] = assets[url.pathname];
      const content = await readFile(new URL(`./${file}`, import.meta.url));
      res.writeHead(200, { ...headers, 'content-type': contentType });
      return res.end(content);
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      if (state.pending) await exclusive(() => state.pending ? settle(state.pending) : null);
      return send(res, 200, { ...state, config: publicConfig, ...(live ? { deployArgs: publicArgs() } : {}) });
    }
    if (req.method === 'GET' && url.pathname === '/api/balance') {
      const address = checkAddress(url.searchParams.get('address'));
      return send(res, 200, { balance: formatEther(await client.getBalance({ address })) });
    }
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json') {
      return send(res, 404, { error: t('페이지를 새로 열어 주세요.', 'Reload the page.') });
    }
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 2048) return send(res, 413, { error: t('요청이 너무 깁니다.', 'The request is too long.') });
    }
    const body = JSON.parse(raw);
    if (url.pathname === '/api/prepare') return send(res, 200, await exclusive(() => prepare(body)));
    if (url.pathname === '/api/cancel') {
      await exclusive(async () => {
        if (state.signing && state.signing.id === body.id) await save({ ...state, signing: undefined });
      });
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/api/retry') return send(res, 200, await exclusive(() => retrySigning(body.id)));
    if (url.pathname === '/api/record') {
      await exclusive(async () => {
        if (!hashPattern.test(body.hash) || !state.signing || state.signing.id !== body.id || state.pending) {
          reject(t('다시 배포하기 전에 기존 거래 해시를 확인해 주세요.', 'Check the existing transaction hash before deploying again.'), 409);
        }
        const pending = { ...state.signing, hash: body.hash };
        await save({ ...state, pending, signing: undefined });
      });
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: t('요청을 찾지 못했습니다.', 'Request not found.') });
  } catch (e) {
    if (!e.status) console.log('Mainnet signing service:', e.shortMessage ?? e.name);
    return send(res, e.status || 502, { error: e.status ? e.message : rpcUnavailable });
  }
}).listen(port, '127.0.0.1', () => console.log(`HSK mainnet ${live ? 'live ' : ''}signing page http://${host}/`));
