# TAP Lounge × HSK Chain

HSK Chain Horizon Hackathon · Seoul — Track 1, AI Agent Trading.

TAP Lounge is a voice-first trading lounge. Its characters read the HSKSwap market on-chain, explain it, and turn "HSK 0.5 USDT 매수해 줘" ("buy 0.5 USDT of HSK") into an order card. The user signs that order in their own wallet. An on-chain policy then decides whether it may run, and our executor swaps it on HSKSwap.

By default the AI never signs and never holds keys: the user signs every order. Two optional testnet-only modes let Takaki trade with no clicks, inside the same on-chain limits:
- **Takaki mode on the demo site** (`site/src/agent.js`). "Let Takaki trade" makes a testnet wallet in the visitor's browser; its key is stored in that browser only (localStorage), and "Forget this wallet" deletes it. A clear chat order (side and amount) is signed and sent at once; anything unclear waits for "go". It signs only on chain 133, only for the demo's four contracts (strategy, executor, WHSK, USDT), at most 12 orders in 10 minutes. On her first order she approves the strategy limits herself.
- **Agent wallet in the lounge** (`lounge/lib/hsk-agent.js`): a testnet-only key held by the lounge server, with stop switches checked before every transaction.

- **Live demo (testnet, runs in the browser, hosted by Takaki, the lounge's chat character):** https://tap-lounge-hsk.pokkilab.workers.dev
- **Submission write-up:** [docs/hackathon.md](docs/hackathon.md)

## How an order runs

```
voice / text ──► order card (side, USDT amount)
                     │  user signs in their wallet
                     ▼
HskWalletExecutorV4.swapOrder ──► HskLiveQuoteReporter: HSKSwap spot price, 1-hour TWAP, APRO check
                     │
                     ▼
HskStrategyStudioV3.evaluate ──► Buy / Sell, or a recorded hold:
                     │            order cap 5 USDT · cumulative cap 20 USDT · crash rule on buys ·
                     │            stale quote · price guard · balance too small
                     ▼
HSKSwap SwapRouter02 (WHSK/USDT 0.3%) ──► output straight back to the user's wallet, minimum-output enforced
```

- **Who picks the side:** the user.
- **What the contracts guard:** limits, crash rule, price checks and balances.
- **What is recorded on-chain:**
  - every decision, including holds;
  - the wallet's WHSK weight and the owner's reference target;
  - the price evidence (spot, TWAP and oracle).

## Contracts

| Network | Contract | Address |
|---|---|---|
| Testnet (133) | HskStrategyStudioV3 | [`0xdbc21e9048e7536b9880a4f33ba1de9cb036334a`](https://testnet-explorer.hskchain.net/address/0xdbc21e9048e7536b9880a4f33ba1de9cb036334a) |
| Testnet (133) | HskWalletExecutorV4 | [`0x6fab52e5b5e642f449e6fe1d4ff7d97ad9dfe98c`](https://testnet-explorer.hskchain.net/address/0x6fab52e5b5e642f449e6fe1d4ff7d97ad9dfe98c) |
| Testnet (133) | HskLiveQuoteReporter | [`0x668c6B15Ff9790f259f65112FDA216b610cf1BFB`](https://testnet-explorer.hskchain.net/address/0x668c6B15Ff9790f259f65112FDA216b610cf1BFB) |
| Mainnet (177) | HskStrategyStudio (v1, verified) | [`0x1ba0c02256080ff749ec20ce1c4302c41548d4b4`](https://hsk.blockscout.com/address/0x1ba0c02256080ff749ec20ce1c4302c41548d4b4?tab=contract) |
| Mainnet (177) | HskWalletExecutor (v1, verified) | [`0x39b97c54441e879928b10262ff703c7132cd5a2a`](https://hsk.blockscout.com/address/0x39b97c54441e879928b10262ff703c7132cd5a2a?tab=contract) |

Real HSKSwap swaps through executor v4 on testnet:
- [Sell](https://testnet-explorer.hskchain.net/tx/0x317e5b8ef76791fbc97922b28e14403f3862131da2388b9d93ffa2c0a1315249): 0.01 WHSK → 0.5407 USDT.
- [Buy](https://testnet-explorer.hskchain.net/tx/0x5d980eee8a1b861bd2d2cffb3db638abe26dd8c498d1d7f9f7550fc2e567ce2d): 0.5 USDT → 0.0092 WHSK.
- [Takaki mode, no clicks](https://testnet-explorer.hskchain.net/tx/0x36a6c9a5d454cee9761daa2667c0e07685eaa00469abb335eeec65a0ac6856f3): a chat order written in Korean (meaning "sell 0.2 USDT of HSK") on the live demo → 0.003688 WHSK → 0.1994 USDT.

Every deployment, with its transactions, is recorded in the `*-deployment.json` files.

Earlier versions are kept for the record:
- v1 used a simulated portfolio.
- v2/v3 let a target weight pick the side. Their testnet sources are verified on the explorer.

## Repository layout

| Path | What |
|---|---|
| `contracts/` | Solidity 0.8.30. Current: `HskStrategyStudioV3`, `HskWalletExecutorV4`, `HskLiveQuoteReporter`. Earlier: v1–v3 |
| `test/` | Contract tests on a local Anvil node with mock tokens, pool, router and oracle, plus fork tests against HSK mainnet and testnet |
| `scripts/` | In-memory solc build, testnet deploy scripts, a local signing page for the owner's mainnet deploy (`npm run sign:mainnet-live`), and explorer source verification |
| `lounge/` | Agent-side code from the TAP Lounge app (see below) |
| `site/` | The browser demo on Cloudflare Workers. Static page plus one Worker route, `POST /api/chat`: Takaki, the lounge's host character (Claude Haiku via DGrid), answers from the HSKSwap snapshot the visitor's browser read from HSK mainnet (validated as numbers; HSK RPCs refuse Worker requests) plus exchange quotes the Worker fetches, and can propose an order card. Chat text and token balances (never the address) reach the Worker and the LLM gateway. Daily caps per visitor in D1; IPs are never stored, only a salted daily hash. `site/src/agent.js` is Takaki mode (the in-browser testnet wallet) and `site/src/face.js` reads her expression tags. Takaki's art (`site/public/img/takaki/`) is served by the demo only and is not in this repository or under its license |

### `lounge/`

These files are taken from the full TAP Lounge app (Node server, voice runtime, dashboard). The app itself stays private because it carries API keys and licensed character assets.

| File | Role |
|---|---|
| `lib/hsk-market.js` | Reads HSKSwap mainnet every 30 s. Covers slot0, liquidity, pool balances, the pool's own 1-hour TWAP and APRO HSK/USD. Builds the slippage table for $100 / $1,000 / $10,000. Measures the spread against the Gate, KuCoin and MEXC bid/ask after the pool fee, slippage and an assumed 0.1% exchange fee |
| `lib/hsk-testnet.js` | Server side of an order. Reads the policy and balances, asks `previewDecision`, and builds the unsigned wrap, approve and swap transactions. Reads receipts back into a result |
| `lib/hsk-agent.js` | Optional agent wallet for autonomous execution on testnet: a testnet-only key held by the lounge server signs every step of an order (policy, wrap, approvals, the USDT-making sell, the swap) with no clicks. It refuses any chain but 133 and any address outside WHSK/USDT/strategy/executor, runs one order at a time, and has a one-time warm-up so each order on stage is a single swap (about 2 s to send, 5–6 s to confirm). The on-chain caps still apply |
| `lib/voice/hsk-voice.js` | Speech to intent (order, status, policy, explain), plus the character lines for each step: signing, pending, done, held, blocked, rejected |
| `public/js/hsk-wallet.js` | Wallet panel: connect, chain switch, setup steps and swap, receipt polling |
| `skills/hsk-market/SKILL.md` | How the voice agent answers "HSK 시세 어때?" |

## Run the tests

Needs Node 22+.

```bash
npm ci
npm run test:offline   # contract tests on local Anvil + lounge unit tests
npm test               # also runs the mainnet / testnet fork tests (network)
```

## Deploy to mainnet

The owner deploys from their own wallet. No private key ever touches this code.

```bash
npm run sign:mainnet-live   # opens http://127.0.0.1:4269, two wallet signatures
```

## Limits

- **Where swaps run:** real swaps run on HSK testnet. The current mainnet contracts are v1; v3 and v4 are rehearsed on a mainnet fork against the real 6-decimal USDT and router.
- **Cumulative cap:** 20 USDT per wallet for the life of the strategy contract. It does not reset on re-approval.
- **APRO oracle:** it serves only whitelisted contracts. Until our reporter is whitelisted, the mainnet deviation check is recorded as "oracle unavailable". The price floor is then the pool spot price minus 1%, plus the caller's minimum output.
- **Spread figures:** they exclude transfer cost and time between HSK Chain and exchanges.
- **Testnet prices:** the testnet pool price (~54 USDT per WHSK) is arbitrary test data. The real price is the mainnet figure the lounge shows.

## License

[MIT](LICENSE)
