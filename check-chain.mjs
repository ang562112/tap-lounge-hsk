import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

const networks = {
  testnet: { id: 133, rpc: 'https://testnet.hskchain.net', explorer: 'https://testnet-explorer.hskchain.net' },
  mainnet: { id: 177, rpc: 'https://mainnet.hskchain.net', explorer: 'https://hsk.blockscout.com' },
};

const officialMainnetTokens = {
  WHSK: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1',
  USDT: '0xf1b50ed67a9e2cc94ad3c477779e2d4cbfff9029',
};

const addressPattern = /^0x[0-9a-f]{40}$/i;
const txPattern = /^0x[0-9a-f]{64}$/i;

async function rpc(network, method, params = []) {
  const response = await fetch(network.rpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'hsk-hackathon-deployment-check/1.0' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const { result, error } = await response.json();
  if (error) throw new Error(`${method}: ${error.message}`);
  return result;
}

async function check(networkName, { account, creationData, transaction }) {
  const network = networks[networkName];
  const [chainId, blockNumber] = await Promise.all([rpc(network, 'eth_chainId'), rpc(network, 'eth_blockNumber')]);
  if (Number(chainId) !== network.id) throw new Error(`Expected chain ID ${network.id}, got ${Number(chainId)}`);
  const report = { network: networkName, chainId: network.id, checkedBlock: Number(blockNumber), explorer: network.explorer };

  if (networkName === 'mainnet') {
    report.tokens = await Promise.all(Object.entries(officialMainnetTokens).map(async ([symbol, address]) => {
      const code = await rpc(network, 'eth_getCode', [address, blockNumber]);
      if (code === '0x') throw new Error(`${symbol}: no contract code at ${address}`);
      return { symbol, address };
    }));
  }

  if (account) {
    const wei = BigInt(await rpc(network, 'eth_getBalance', [account, blockNumber]));
    const scale = 10n ** 18n;
    const fractional = (wei % scale).toString().padStart(18, '0').replace(/0+$/, '');
    report.account = { address: account, balanceHsk: fractional ? `${wei / scale}.${fractional}` : `${wei / scale}` };
  }

  if (creationData) {
    const data = (await readFile(creationData, 'utf8')).trim();
    if (!/^0x(?:[0-9a-f]{2})+$/i.test(data)) throw new Error('Expected hex creation data including constructor arguments');
    const gas = await rpc(network, 'eth_estimateGas', [{ from: account, data, value: '0x0' }]);
    report.estimatedExecutionGas = Number(gas);
  }

  if (transaction) {
    const receipt = await rpc(network, 'eth_getTransactionReceipt', [transaction]);
    if (!receipt) throw new Error('Transaction receipt unavailable on this network');
    if (receipt.status !== '0x1' || !receipt.contractAddress) throw new Error('Expected a successful contract creation');
    if (account && receipt.from.toLowerCase() !== account.toLowerCase()) throw new Error('Deployer does not match --account');
    const code = await rpc(network, 'eth_getCode', [receipt.contractAddress, receipt.blockNumber]);
    if (code === '0x') throw new Error('No contract code at the receipt block');
    report.deployment = {
      contract: receipt.contractAddress,
      from: receipt.from,
      block: Number(receipt.blockNumber),
      explorer: `${network.explorer}/tx/${receipt.transactionHash}`,
    };
  }

  return report;
}

try {
  const { values } = parseArgs({ options: {
    network: { type: 'string' },
    account: { type: 'string' },
    'creation-data': { type: 'string' },
    transaction: { type: 'string' },
  } });
  const { network, account, 'creation-data': creationData, transaction } = values;
  if (network && !Object.hasOwn(networks, network)) throw new Error('Use --network testnet or --network mainnet');
  if (account && !addressPattern.test(account)) throw new Error('--account must be a public EVM wallet address');
  if (creationData && (!network || !account)) throw new Error('--creation-data requires --network and --account');
  if (transaction && (!network || !txPattern.test(transaction))) throw new Error('--transaction requires an explicit --network and a transaction hash');
  const selected = network ? [network] : Object.keys(networks);
  const reports = await Promise.all(selected.map((name) => check(name, { account, creationData, transaction })));
  console.log(JSON.stringify(reports, null, 2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
