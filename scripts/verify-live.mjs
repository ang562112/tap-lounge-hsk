// Source-verifies the live contracts recorded in a deployment file on Blockscout.
//   node scripts/verify-live.mjs --network mainnet   reads mainnet-live-deployment.json (written by the signing page)
//   node scripts/verify-live.mjs --network testnet   reads testnet-live3-deployment.json
//   add --file testnet-live2-deployment.json (or testnet-live-deployment.json) to verify an earlier testnet deployment
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { buildLive, liveContracts } from './live-build.mjs';
import { liveNetworks } from './live-config.mjs';

const { values } = parseArgs({ options: { network: { type: 'string', default: 'mainnet' }, file: { type: 'string' } } });
const network = liveNetworks[values.network];
if (!network) throw new Error('Use --network mainnet or --network testnet');
const file = values.file ?? (values.network === 'mainnet' ? 'mainnet-live-deployment.json' : 'testnet-live3-deployment.json');
if (!/^[\w.-]+-deployment\.json$/.test(file)) throw new Error('Expected a *-deployment.json file in the project folder');
const manifest = JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));
if (manifest.chainId !== network.chainId) throw new Error('Deployment manifest belongs to a different chain');
const proofPath = new URL(`../${file.replace(/-deployment\.json$/, '-source-verification.json')}`, import.meta.url);
const { standardInput } = await buildLive();
const inputBlob = () => new Blob([JSON.stringify(standardInput)], { type: 'application/json' });

async function request(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status} on ${new URL(url).pathname}`);
  return response.json();
}

async function verify(name, address) {
  const sourcePath = liveContracts[name];
  const source = standardInput.sources[sourcePath].content;
  const base = `${network.explorer}/api/v2/smart-contracts/${address}`;
  const current = await request(base).catch(() => ({}));
  if (!current.is_fully_verified) {
    const form = new FormData();
    form.set('compiler_version', 'v0.8.30+commit.73712a01');
    form.set('license_type', '3');
    form.set('files[0]', inputBlob(), 'live-standard-input.json');
    await request(`${base}/verification/via/standard-input`, { method: 'POST', body: form });
  }
  for (let i = 0; i < 20; i++) {
    const reply = await request(base).catch(() => ({}));
    if (reply.is_fully_verified) {
      if (reply.name !== name || reply.source_code !== source) throw new Error(`Source mismatch for ${name}`);
      return { address, compiler: reply.compiler_version, contractUrl: `${network.explorer}/address/${address}?tab=contract` };
    }
    await wait(3000);
  }
  throw new Error(`Explorer verification is still pending for ${name}`);
}

const results = {};
for (const name of Object.keys(liveContracts)) {
  const address = manifest.contracts?.[name]?.address;
  if (!address) continue;
  results[name] = await verify(name, address);
  console.log(`Explorer verified ${name} · ${address}`);
}
if (Object.keys(results).length) await writeFile(proofPath, JSON.stringify({ chainId: network.chainId, contracts: results }, null, 2) + '\n');
else console.log('No v2 deployment recorded yet');
