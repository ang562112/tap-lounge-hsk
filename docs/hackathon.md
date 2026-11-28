# TAP Lounge × HSK Chain — Track 1 (AI Agent Trading)

HSK Chain Horizon Hackathon · Seoul. Deadline 2026-12-03 13:00 KST, Demo Day 2026-12-05.

## Links

- **Demo (HSK testnet, runs in the browser, no account):** https://tap-lounge-hsk.pokkilab.workers.dev
- **Code:** https://github.com/ang562112/tap-lounge-hsk
- **Video (3 minutes):** to be added

## One line

A voice-first trading agent for HSK Chain: it watches the HSKSwap market on-chain, spots spreads against centralized exchanges, and executes owner-approved orders inside an on-chain risk policy.

## What it does

| Track 1 asks for | TAP Lounge |
|---|---|
| Trade on a DEX such as HSKSwap | Each approved order is swapped on HSKSwap (Uniswap V3) through SwapRouter02 by our executor contract. Tokens go straight back to the user's wallet, with a minimum-output guard. Market data comes from the HSKSwap WHSK/USDT 0.3% pool on mainnet |
| Monitor markets, analyze on-chain data | Pool spot price (`slot0`), active liquidity, pool balances and the pool's own 1-hour TWAP (`observe`) every 30 s. Slippage table for $100 / $1,000 / $10,000 |
| Spot arbitrage and spread opportunities in real time | Compares the HSKSwap price (after the 0.3% pool fee and slippage) with live Gate, KuCoin and MEXC bid/ask, minus an assumed 0.1% exchange taker fee. Flags an opportunity only when something is left after costs. Transfer cost and time are shown as excluded. The APRO HSK/USD oracle is shown as a reference and marked stale when old |
| Execute orders autonomously with strict risk control and stop-loss | The on-chain policy (`approve`) caps each order and the cumulative amount and holds buys after a sharp 1-hour drop. Every order is checked by the contract and the decision is recorded on-chain. Takaki mode on the demo (`site/src/agent.js`) and the lounge agent wallet (`lounge/lib/hsk-agent.js`) run orders with no clicks inside those limits. The private lounge app adds daily/total loss stops, a pre-order depth check, smaller size in rough markets, and an emergency stop for everything (not in this repository) |
| Conversational interface: positions, PnL, size, frequency, risk appetite, target assets | Voice and text characters. "HSK 시세 어때?" answers with the live HSKSwap price, 1-hour change and spread. "HSK 0.5 테더 매수해 줘" builds an order card that the user approves in their own wallet; "주문 됐어?" answers from the last on-chain result |

By default the AI never signs and never holds keys. It turns words into a structured order and explains the market; the user picks the side and signs, and the contract decides whether that order may run. Two optional testnet-only modes let Takaki trade with no clicks, inside the same on-chain limits. On the demo site, Takaki mode makes a testnet wallet in the visitor's browser (stored in that browser only; "Forget this wallet" deletes it): clear orders go at once, anything unclear waits for "go"; chain 133 and the demo's four contracts only, at most 12 orders in 10 minutes. In the lounge, a testnet-only key held by the lounge server does the same, and asks "send it?" for anything ambiguous. Proof: [a no-click Takaki-mode swap](https://testnet-explorer.hskchain.net/tx/0x36a6c9a5d454cee9761daa2667c0e07685eaa00469abb335eeec65a0ac6856f3) from a chat order written in Korean on the live demo.

## Official HSK products used

- **HSKSwap**: live pool reads (spot, liquidity, TWAP) on mainnet; the executor contract prices each order from the pool and swaps through SwapRouter02.
- **HSK Chain official token contracts**: WHSK `0xB210D2120d57b758EE163cFfb43e73728c471Cf1`, USDT `0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029`.
- **APRO price feed** listed in the HSK Chain docs (Tools › Oracle): HSK/USD `0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b`.
- **HSK Chain mainnet** deployment with verified source (see below).

## On-chain evidence

Mainnet (chain 177), deployed and source-verified 2026-11-23:

| Contract | Address |
|---|---|
| HskStrategyStudio | [`0x1ba0c02256080ff749ec20ce1c4302c41548d4b4`](https://hsk.blockscout.com/address/0x1ba0c02256080ff749ec20ce1c4302c41548d4b4?tab=contract) |
| HskWalletExecutor | [`0x39b97c54441e879928b10262ff703c7132cd5a2a`](https://hsk.blockscout.com/address/0x39b97c54441e879928b10262ff703c7132cd5a2a?tab=contract) |

Strategy contract v3 and executor v4 (current). The executor prices each order from the HSKSwap pool, compares it with the pool's 1-hour average for the crash rule, then swaps through the HSKSwap SwapRouter02. On mainnet it also runs an APRO deviation check; HSK testnet has no APRO feed, so the check is recorded as off there.

The user chooses buy or sell. The strategy contract decides whether that order may run: the per-order cap (5 USDT), the cumulative cap (20 USDT), the crash rule on buys (a drop of 5% against the pool's 1-hour average holds buys), a fresh price quote, and whether the wallet really holds the token it pays with. Anything else is recorded on-chain as a hold, and no token moves. The wallet's WHSK weight and the owner's reference target are recorded with every decision.

| Network | Contract | Address |
|---|---|---|
| Testnet | HskStrategyStudioV3 | [`0xdbc21e9048e7536b9880a4f33ba1de9cb036334a`](https://testnet-explorer.hskchain.net/address/0xdbc21e9048e7536b9880a4f33ba1de9cb036334a) |
| Testnet | HskWalletExecutorV4 | [`0x6fab52e5b5e642f449e6fe1d4ff7d97ad9dfe98c`](https://testnet-explorer.hskchain.net/address/0x6fab52e5b5e642f449e6fe1d4ff7d97ad9dfe98c) |
| Testnet | HskLiveQuoteReporter | [`0x668c6B15Ff9790f259f65112FDA216b610cf1BFB`](https://testnet-explorer.hskchain.net/address/0x668c6B15Ff9790f259f65112FDA216b610cf1BFB) |
| Mainnet | deployed by the owner wallet from the signing page | — |

Real HSKSwap swaps on testnet through executor v4, under one policy approval:
- Sell (wallet 64.2% WHSK, reference target 30%): 0.01 WHSK → 0.5407 USDT ([tx](https://testnet-explorer.hskchain.net/tx/0x317e5b8ef76791fbc97922b28e14403f3862131da2388b9d93ffa2c0a1315249))
- Buy right after (wallet 30.8% WHSK, reference target 30%): 0.5 USDT → 0.0092 WHSK ([tx](https://testnet-explorer.hskchain.net/tx/0x5d980eee8a1b861bd2d2cffb3db638abe26dd8c498d1d7f9f7550fc2e567ce2d))

Earlier version (strategy v2 + executor v3, the target weight decided the side), source-verified on the testnet explorer on 2026-11-28: [studio](https://testnet-explorer.hskchain.net/address/0x4962b079815adab6ce0370210662f491aa69839b?tab=contract), [executor](https://testnet-explorer.hskchain.net/address/0x6cbb73d63367abec3d5f6a921f292fac25376aa7?tab=contract), [reporter](https://testnet-explorer.hskchain.net/address/0x7D0f0565211f81bFA70f75A76E5c0703d00ce5ee?tab=contract); its swaps: [sell](https://testnet-explorer.hskchain.net/tx/0x938ae9e49dd4e9309f7e1fbba4e3c9eeca96574f1b83116ded7f029804a946ce), [buy](https://testnet-explorer.hskchain.net/tx/0x77b01e0ef554e58900d303348b06c8c0be7787d883ab7f12a493d9e4ebda2e49).

Testnet (chain 133) order receipts:
- Voice order, 1 USDT simulated sell: [tx](https://testnet-explorer.hskchain.net/tx/0xeab1c03d0aa8be1e3357dc5cd57fd857901cd5f4953611c88027c63f4e5c5e2a)
- Voice order, 1 USDT simulated buy: [tx](https://testnet-explorer.hskchain.net/tx/0x1512deae7ba34e115e41d6bd8bf2f58eaf2ccb12b2377ac88728b99803a98b2a)
- 6 USDT voice order blocked by the 5 USDT cap: [tx](https://testnet-explorer.hskchain.net/tx/0x1dcaf27aa6bcec3991bf34121d32cb765798c0c535ddaf183d739b852e7b0b81)

## Where the code is

In this repository:

| Part | File |
|---|---|
| Contracts (current: strategy v3, executor v4, reporter) | `contracts/`, tests in `test/` |
| HSKSwap live market + spread detection | `lounge/lib/hsk-market.js` (tests: `lounge/test/hsk-market.test.js`) |
| HSK order flow (owner-signed: one token approval up to the cumulative cap → swapOrder per order; a sell first wraps any missing HSK into WHSK) | `lounge/lib/hsk-testnet.js` (tests: `lounge/test/hsk-testnet-swap.test.js`), `lounge/lib/voice/hsk-voice.js`, `lounge/public/js/hsk-wallet.js` |
| Voice skill for market questions | `lounge/skills/hsk-market/SKILL.md` |
| Browser demo (orders need no server keys; Takaki's chat is one Worker route) | `site/` |
| Takaki mode (in-browser testnet wallet, pace limit, contract allow-list) | `site/src/agent.js` (tests: `site/test/agent.test.mjs`) |

The rest of the TAP Lounge app (voice runtime, risk controls such as daily/total loss stops, depth checks and volatility sizing, the strategy flow screen) stays in the private app repository because it carries API keys and licensed character assets.

## Demo (3 minutes)

| Time | Scene |
|---|---|
| 0:00 | Problem: strategies live in people's heads; execution should follow rules you can audit |
| 0:20 | Ask "HSK 시세 어때?" → live HSKSwap price, 1-hour change, spread vs Gate/KuCoin |
| 0:50 | Approve the strategy policy in the wallet (order cap, crash rule) |
| 1:20 | Voice order ("HSK 0.5 테더 매수해 줘") → order card → wallet signature → real HSKSwap swap and the contract decision on the explorer |
| 1:50 | Oversized order → the contract blocks it (the rejection is the point) |
| 2:20 | Strategy flow screen: conflict check, stress scenarios, record-based recheck |
| 2:45 | "You say it, you sign it, and the contract keeps it inside the limits you approved." |

## Limits (stated plainly)

- Real swaps run on HSK testnet. On mainnet the strategy v3 and executor v4 contracts are ready to deploy from the owner's wallet (rehearsed on a mainnet fork with the real 6-decimal USDT and router).
- The cumulative cap (20 USDT) is per wallet for the lifetime of the strategy contract. It does not reset on re-approval; this is a deliberate guard for the demo.
- The crash rule compares the spot price with the pool's 1-hour average. If the pool cannot serve that average, the rule is skipped and the event says so.
- A sell pays with WHSK. If the wallet holds only native HSK, the lounge first asks the user to wrap the missing amount (one extra signature).
- Testnet USDT has no faucet; a wallet gets it by selling WHSK first.
- The APRO HSK/USD feed only serves whitelisted contracts. Until APRO whitelists our reporter, the mainnet deviation check is recorded as "oracle unavailable" and skipped; the price floor is then the pool spot price minus 1% and the caller's minimum output.
- Spread detection excludes transfer cost and time between HSK Chain and exchanges.
- The APRO HSK/USD feed updates on 0.5% moves, so it can be hours old; it is used as a reference, not as the trading price.
