import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';

const explorer = 'https://hsk.blockscout.com';
const local = 'http://127.0.0.1:4268';
const contracts = [
  ['HskStrategyStudio', 'standard-input.json'],
  ['HskWalletExecutor', 'wallet-standard-input.json'],
];
const proof = new URL('../mainnet-source-verification.json', import.meta.url);

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} on ${new URL(url).pathname}`);
  return response.json();
}

async function verify(name, buildFile, record) {
  const source = await readFile(new URL(`../contracts/${name}.sol`, import.meta.url), 'utf8');
  const base = `${explorer}/api/v2/smart-contracts/${record.address}`;
  const current = await request(base);
  if (!current.is_fully_verified) {
    const input = await readFile(new URL(`../build/${buildFile}`, import.meta.url));
    const form = new FormData();
    form.set('compiler_version', 'v0.8.30+commit.73712a01');
    form.set('license_type', '3');
    form.set('files[0]', new Blob([input], { type: 'application/json' }), buildFile);
    await request(`${base}/verification/via/standard-input`, { method: 'POST', body: form });
  }
  for (let i = 0; i < 12; i++) {
    const reply = await request(base);
    if (reply.is_fully_verified) {
      if (reply.name !== name || reply.source_code !== source) throw new Error(`Source mismatch for ${name}`);
      return { address: record.address, compiler: reply.compiler_version, contractUrl: record.contractUrl, transactionUrl: record.transactionUrl };
    }
    await wait(3000);
  }
  throw new Error(`Explorer verification is still pending for ${name}`);
}

const results = {};
const status = await request(`${local}/api/status`);
if (status.chainId !== 177) throw new Error('Expected HSK mainnet');
for (const [name, input] of contracts) {
  const record = status.contracts[name];
  if (!record) continue;
  results[name] = await verify(name, input, record);
  console.log(`Explorer verified ${name} · ${record.address}`);
}
if (Object.keys(results).length) await writeFile(proof, JSON.stringify({ chainId: 177, contracts: results }, null, 2) + '\n');
else console.log('Waiting for wallet-signed deployments');
