import { mkdir, readFile, writeFile } from 'node:fs/promises';
import solc from 'solc';

const walletExecutor = process.argv.includes('--wallet-executor');
const contractName = walletExecutor ? 'HskWalletExecutor' : 'HskStrategyStudio';
const sourcePath = `contracts/${contractName}.sol`;
const source = await readFile(new URL(`../${sourcePath}`, import.meta.url), 'utf8');
const input = {
  language: 'Solidity',
  sources: { [sourcePath]: { content: source } },
  settings: {
    optimizer: { enabled: true, runs: 200 },
    evmVersion: 'shanghai',
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
  },
};
const compiled = JSON.parse(solc.compile(JSON.stringify(input)));
for (const issue of compiled.errors ?? []) console.error(issue.formattedMessage);
if (compiled.errors?.some((issue) => issue.severity === 'error')) process.exit(1);

const { abi, evm } = compiled.contracts[sourcePath][contractName];
const artifact = {
  compiler: solc.version(), sourcePath, contractName, abi,
  bytecode: `0x${evm.bytecode.object}`,
  deployedBytecode: `0x${evm.deployedBytecode.object}`,
};
const build = new URL('../build/', import.meta.url);
await mkdir(build, { recursive: true });
await Promise.all([
  writeFile(new URL(`${contractName}.json`, build), JSON.stringify(artifact, null, 2) + '\n'),
  writeFile(new URL(walletExecutor ? 'wallet-standard-input.json' : 'standard-input.json', build), JSON.stringify(input, null, 2) + '\n'),
  writeFile(new URL(walletExecutor ? 'wallet-creation-code.txt' : 'creation-data.txt', build), artifact.bytecode + '\n'),
]);
console.log(`${contractName} · Solidity ${artifact.compiler} · ${evm.deployedBytecode.object.length / 2} byte runtime`);
