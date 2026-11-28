// Constructor arguments for HskWalletExecutorV2 on each network (all addresses checked on-chain 2026-11-27).
// Order: studio, HSKSwap WHSK/USDT pool, SwapRouter02, WHSK, USDT, pool fee, APRO HSK/USD feed (0 = guard off),
// maxDeviationBps, maxOracleAge, maxSlippageBps.
const zero = '0x0000000000000000000000000000000000000000';

export const liveNetworks = {
  mainnet: {
    chainId: 177,
    rpc: 'https://mainnet.hsk.xyz',
    explorer: 'https://hsk.blockscout.com',
    // Verified v1 HskStrategyStudio, see mainnet-deployment.json.
    studio: '0x1ba0c02256080ff749ec20ce1c4302c41548d4b4',
    pool: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC',
    router: '0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3',
    quoter: '0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD',
    fee: 3000,
    whsk: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1',
    usdt: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029',
    oracle: '0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b',
    maxDeviationBps: 300,
    // APRO updates HSK/USD on a 0.5% move, so quiet markets leave rounds several hours old.
    maxOracleAge: 86_400,
    maxSlippageBps: 100,
  },
  testnet: {
    chainId: 133,
    rpc: 'https://testnet.hskchain.net',
    explorer: 'https://testnet-explorer.hskchain.net',
    // Verified v1 HskStrategyStudio, see testnet-deployment.json.
    studio: '0xc27bdbc52eee2370a42e6455ff7697a64a3e9812',
    pool: '0xc076FB478b77633736738579c7f48D2539604a50',
    router: '0xa6914E66690c6794244B5f66a09eAEbf66254237',
    quoter: '0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC',
    fee: 3000,
    whsk: '0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6',
    usdt: '0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F',
    oracle: zero,
    maxDeviationBps: 300,
    maxOracleAge: 86_400,
    maxSlippageBps: 100,
  },
};

export const constructorArgs = (network, studio = network.studio) => [
  studio, network.pool, network.router, network.whsk, network.usdt, network.fee, network.oracle,
  network.maxDeviationBps, network.maxOracleAge, network.maxSlippageBps,
];

export const guardNames = ['Passed', 'Off', 'OracleStale', 'OracleUnavailable', 'OracleDeviation', 'DexPriceOutOfRange'];
export const decisionNames = ['Buy', 'Sell', 'InBand', 'Crash', 'StaleQuote', 'OrderLimit', 'TurnoverLimit', 'NoRoom', 'PriceGuard'];
