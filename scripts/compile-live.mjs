// Writes the v2 live-price build: build/HskWalletExecutorV2.json, build/HskLiveQuoteReporter.json and
// build/live-standard-input.json (explorer verification input). The v1 build files are not touched.
import { mkdir, writeFile } from 'node:fs/promises';
import { buildLive, liveContracts } from './live-build.mjs';

const { standardInput, artifacts } = await buildLive();
const build = new URL('../build/', import.meta.url);
await mkdir(build, { recursive: true });
await writeFile(new URL('live-standard-input.json', build), JSON.stringify(standardInput, null, 2) + '\n');
for (const name of Object.keys(liveContracts)) {
  const artifact = artifacts[name];
  await writeFile(new URL(`${name}.json`, build), JSON.stringify(artifact, null, 2) + '\n');
  console.log(`${name} · Solidity ${artifact.compiler} · ${(artifact.deployedBytecode.length - 2) / 2} byte runtime`);
}
