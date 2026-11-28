// In-memory Solidity builds for the live-price v2 contracts. Same compiler settings as scripts/compile.mjs.
import { readFile } from 'node:fs/promises';
import solc from 'solc';

const root = new URL('../', import.meta.url);
const settings = {
  optimizer: { enabled: true, runs: 200 },
  evmVersion: 'shanghai',
  outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } },
};

// One standard input for every live contract. Each contract's bytecode depends only on the files it imports, so
// adding files here does not change earlier builds (HskWalletExecutorV2 stays identical to its testnet deployment).
export const liveSources = [
  'contracts/HskLiveQuoteReporter.sol', 'contracts/HskWalletExecutorV2.sol',
  'contracts/HskStrategyStudioV2.sol', 'contracts/HskWalletExecutorV3.sol',
  'contracts/HskStrategyStudioV3.sol', 'contracts/HskWalletExecutorV4.sol',
];
export const liveContracts = {
  HskStrategyStudioV2: liveSources[2], HskWalletExecutorV3: liveSources[3],
  HskLiveQuoteReporter: liveSources[0], HskWalletExecutorV2: liveSources[1],
  HskStrategyStudioV3: liveSources[4], HskWalletExecutorV4: liveSources[5],
};

async function input(paths) {
  const sources = {};
  for (const path of paths) sources[path] = { content: await readFile(new URL(path, root), 'utf8') };
  return { language: 'Solidity', sources, settings };
}

function compile(standardInput) {
  const output = JSON.parse(solc.compile(JSON.stringify(standardInput)));
  const errors = (output.errors ?? []).filter((issue) => issue.severity === 'error');
  for (const issue of output.errors ?? []) if (issue.severity !== 'warning' || process.env.SOLC_WARNINGS) console.error(issue.formattedMessage);
  if (errors.length) throw new Error(errors.map((issue) => issue.formattedMessage).join('\n'));
  const artifacts = {};
  for (const [sourcePath, contracts] of Object.entries(output.contracts)) {
    for (const [contractName, { abi, evm }] of Object.entries(contracts)) {
      artifacts[contractName] = {
        compiler: solc.version(), sourcePath, contractName, abi,
        bytecode: `0x${evm.bytecode.object}`, deployedBytecode: `0x${evm.deployedBytecode.object}`,
      };
    }
  }
  return artifacts;
}

/** The v2 executor and reporter, plus the standard JSON input used for explorer verification. */
export async function buildLive() {
  const standardInput = await input(liveSources);
  return { standardInput, artifacts: compile(standardInput) };
}

/** The verified v1 studio (unchanged source) and the test doubles, for tests only. */
export async function buildTestKit() {
  const studio = compile(await input(['contracts/HskStrategyStudio.sol']));
  const mocks = compile(await input(['test/mocks/HskLiveMocks.sol']));
  return { ...studio, ...mocks };
}
