// TAP Lounge × HSK Chain — browser demo. No server keys: it reads HSK Chain directly, and either the visitor's own
// wallet signs every step, or Takaki's testnet-only wallet made in this browser does (src/agent.js). Same order rules
// as the lounge (lounge/lib/hsk-testnet.js), ported to the browser.
import {
  createPublicClient, decodeEventLog, defineChain, encodeFunctionData, formatUnits, http, parseAbi, parseUnits, toHex,
} from 'viem';
import executorAbi from '../../lounge/lib/hsk-testnet-v2-abi.json';
import dep from '../../lounge/lib/hsk-testnet-deployment.json';
import { hskIntent } from '../../lounge/lib/voice/hsk-voice.js';
import { createHskMarket } from '../../lounge/lib/hsk-market.js';
import { FACES, readFace } from './face.js';
import { MODE_SLOT, createTakakiWallet, safeStorage, sayGo, sayNo } from './agent.js';

const TESTNET = defineChain({
  id: 133, name: 'HashKey Chain Testnet', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hsk.xyz'] } },
  blockExplorers: { default: { name: 'HSK Testnet Explorer', url: 'https://testnet-explorer.hskchain.net' } },
});
const CHAIN_HEX = '0x85';
const EXPLORER = TESTNET.blockExplorers.default.url;
const FAUCET = 'https://faucet.hsk.xyz';
const ORDER_CAP = 5_000_000n; // micro-USDT
const TOTAL_CAP = 20_000_000n;
const CRASH_BPS = 500;
const GAS_RESERVE = 2_000_000_000_000_000n; // 0.002 HSK left for gas after a wrap
const SWAP_GAS = '0x7a120'; // 500k: the executor needs at least 300k at entry (MIN_GAS)

const policyAbi = parseAbi([
  'struct Policy { address agent; address reporter; uint64 version; uint16 targetBps; uint16 crashBps; uint64 orderCap; bool active; }',
  'struct Portfolio { uint256 whsk; uint64 cash; uint64 turnover; }',
  'struct Quote { uint64 id; uint64 version; uint64 observedAt; uint64 price; int32 hourChangeBps; }',
  'function state(address owner) view returns (Policy policy, Portfolio portfolio, Quote quote, uint64 lastDecisionQuote)',
  'function approve(address agent, address reporter, uint16 targetBps, uint64 orderCap, uint16 crashBps) returns (uint64)',
]);
const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)',
  'function decimals() view returns (uint8)', 'function approve(address, uint256) returns (bool)', 'function deposit() payable',
]);
const DECISIONS = [
  'Bought', 'Sold', 'Held (in band)', 'Held: the crash rule stopped this buy', 'Held: the price quote was too old',
  'Blocked: over the 5 USDT per-order cap', 'Blocked: over the 20 USDT total cap',
  'Held: wallet balance or remaining cap is too small', 'Held: the price guard stopped it',
];

// Testnet blocks come every 2 s; viem's default 4 s receipt polling doubled every wait
const client = createPublicClient({ chain: TESTNET, pollingInterval: 500, transport: http(undefined, { timeout: 12_000, retryCount: 1 }) });
const read = (address, abi, functionName, args) => client.readContract({ address, abi, functionName, ...(args ? { args } : {}) });
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const $ = (id) => document.getElementById(id);
const fmt = (v, d = 4) => (Number.isFinite(v) ? v.toLocaleString('en-US', { maximumFractionDigits: d }) : '—');

// ---------- state ----------
let owner = null; // the address that trades: the visitor's wallet, or Takaki's wallet in Takaki mode
let walletAddr = null; // the visitor's browser wallet (MetaMask etc.), when connected
let usdtDec = null;
let snap = null; // last read of the trading address
let busy = false;

const store = safeStorage();
const takaki = createTakakiWallet({ chain: TESTNET, rpc: TESTNET.rpcUrls.default.http[0], allowed: [dep.studio, dep.executor, dep.whsk, dep.usdt], storage: store });
let mode = store.get(MODE_SLOT) === 'takaki' && takaki.address ? 'takaki' : 'wallet';
if (mode === 'takaki') owner = takaki.address;
let waitingCard = false; // in Takaki mode: a card she proposed, waiting for "go"

function setBusy(on) {
  busy = on;
  for (const id of ['connectBtn', 'approveBtn', 'previewBtn', 'sendBtn', 'cmdBtn', 'agentBtn', 'useWallet', 'forgetAgent', 'fundAgent']) {
    const el = $(id);
    if (el) el.disabled = on || (!['connectBtn', 'cmdBtn', 'agentBtn', 'useWallet', 'forgetAgent', 'fundAgent'].includes(id) && !owner);
  }
  // Takaki approves the strategy herself on her first order; the visitor's wallet must approve first
  if (!on && snap && mode === 'wallet') $('sendBtn').disabled = !snap.ready;
}

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
function paintMode() {
  const t = mode === 'takaki';
  $('agentBox').hidden = !t;
  $('agentBtn').classList.toggle('on', t);
  $('agentBtn').setAttribute('aria-pressed', String(t));
  $('agentBtn').textContent = t ? 'Takaki is trading ✓' : 'Let Takaki trade';
  $('signerTag').textContent = t ? 'Takaki signs' : 'your wallet signs';
  $('sendBtn').textContent = t ? 'Send · Takaki signs' : 'Sign & send';
  $('approveNote').hidden = !t;
  $('cmdNote').textContent = t
    ? 'Takaki reads HSKSwap and sends clear orders from her testnet wallet. Anything unclear waits for your "go".'
    : 'Takaki reads HSKSwap and fills the order card. You still check it and sign.';
  $('agentAddr').textContent = t && takaki.address ? takaki.address : '';
  $('fundAgent').hidden = !(t && window.ethereum?.request);
  $('connectBtn').textContent = walletAddr ? short(walletAddr) : 'Connect wallet';
  $('connectBtn').className = t ? 'btn btn-sm' : 'cta cta-sm';
}

function log(text, kind = '') {
  const li = document.createElement('li');
  if (kind) li.className = kind;
  li.textContent = text;
  $('steps').append(li);
  return li;
}
function linkTx(li, hash) {
  const a = document.createElement('a');
  a.href = `${EXPLORER}/tx/${hash}`;
  a.target = '_blank';
  a.rel = 'noopener';
  a.textContent = ` ${hash.slice(0, 10)}…`;
  li.append(a);
}

// ---------- wallet ----------
async function ensureChain({ force = false } = {}) {
  if (mode === 'takaki' && !force) return; // Takaki's wallet is fixed to HSK testnet
  const eth = window.ethereum;
  if (await eth.request({ method: 'eth_chainId' }) === CHAIN_HEX) return;
  try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CHAIN_HEX }] }); }
  catch (e) {
    if (Number(e?.code) !== 4902) throw e;
    await eth.request({ method: 'wallet_addEthereumChain', params: [{ chainId: CHAIN_HEX, chainName: TESTNET.name, nativeCurrency: TESTNET.nativeCurrency, rpcUrls: TESTNET.rpcUrls.default.http, blockExplorerUrls: [EXPLORER] }] });
  }
  if (await eth.request({ method: 'eth_chainId' }) !== CHAIN_HEX) throw new Error('Select HSK Chain Testnet in your wallet.');
}

async function connect() {
  if (!window.ethereum?.request) { $('walletLine').textContent = 'Open this page in a browser with an EVM wallet (MetaMask, Rabby…).'; return; }
  setBusy(true);
  try {
    // Already connected: the address button asks the wallet to log in again (account picker / unlock)
    if (walletAddr && mode === 'wallet') {
      try { await window.ethereum.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] }); }
      catch (e) { if (Number(e?.code) === 4001) throw e; }
    }
    // Connecting the visitor's own wallet means they sign again
    mode = 'wallet';
    store.set(MODE_SLOT, 'wallet');
    waitingCard = false;
    const [address] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    await ensureChain();
    walletAddr = address.toLowerCase();
    owner = walletAddr;
    snap = null;
    watchWallet();
    paintMode();
    await refresh();
    setFace('happy');
  } catch (e) {
    $('walletLine').textContent = errorText(e);
  } finally { setBusy(false); }
}

let watching = false;
function watchWallet() {
  if (watching) return;
  watching = true;
  window.ethereum.on?.('accountsChanged', ([a]) => {
    walletAddr = a ? a.toLowerCase() : null;
    if (mode === 'wallet') { owner = walletAddr; snap = null; }
    paintMode();
    refresh();
  });
  window.ethereum.on?.('chainChanged', () => { if (mode === 'wallet') refresh(); });
}

// ---------- Takaki's wallet ----------
function useTakaki() {
  if (busy) return;
  const fresh = !takaki.address;
  takaki.create();
  mode = 'takaki';
  store.set(MODE_SLOT, 'takaki');
  owner = takaki.address;
  snap = null;
  waitingCard = false;
  paintMode();
  setBusy(false);
  refresh();
  if (fresh) {
    takakiSays(ko()
      ? '내 테스트넷 지갑 만들었어. 파우셋에서 이 주소로 HSK 받아 오면 말로 바로 주문할게, 팝업 없이.'
      : "Made my own testnet wallet. Get it some test HSK from the faucet and I'll run your orders straight from chat, no pop-ups.", 'happy');
  } else setFace('happy');
}
function useWallet() {
  if (busy) return;
  mode = 'wallet';
  store.set(MODE_SLOT, 'wallet');
  owner = walletAddr;
  snap = null;
  waitingCard = false;
  paintMode();
  setBusy(false);
  refresh();
}
function forgetTakaki() {
  if (busy || !takaki.address) return;
  if (!window.confirm("Forget Takaki's testnet wallet? Its test tokens stay on-chain, but this page loses the key for good.")) return;
  takaki.forget();
  useWallet();
}
async function copyTakaki() {
  try { await navigator.clipboard.writeText(takaki.address); $('copyAgent').textContent = 'Copied'; }
  catch { $('copyAgent').textContent = 'Select it'; }
  setTimeout(() => { $('copyAgent').textContent = 'Copy'; }, 1600);
}
// Optional: send Takaki's wallet a little test HSK from the visitor's own wallet (they sign it)
async function fundTakaki() {
  if (!window.ethereum?.request || !takaki.address || busy) return;
  setBusy(true);
  $('steps').innerHTML = '';
  try {
    const [a] = await window.ethereum.request({ method: 'eth_requestAccounts' });
    walletAddr = a.toLowerCase();
    watchWallet();
    await ensureChain({ force: true });
    const li = log("Send 0.02 test HSK to Takaki's wallet · sign in your wallet");
    const hash = await window.ethereum.request({ method: 'eth_sendTransaction', params: [{ from: a, to: takaki.address, value: toHex(20_000_000_000_000_000n), chainId: CHAIN_HEX }] });
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    li.textContent = receipt.status === 'success' ? "Sent 0.02 test HSK to Takaki's wallet" : 'The transfer failed on-chain';
    li.className = receipt.status === 'success' ? 'ok' : 'bad';
    linkTx(li, hash);
  } catch (e) { log(errorText(e), 'bad'); }
  finally { setBusy(false); paintMode(); await refresh(); }
}

let flowOwner = null; // the account a signing flow started with
async function sameWallet() {
  if (flowOwner && owner !== flowOwner) throw new Error('The wallet account changed during this order. Start the order again.');
  let [selected] = await window.ethereum.request({ method: 'eth_accounts' });
  // A locked wallet or an expired connection returns no accounts: ask again (no pop-up if still connected)
  if (!selected) [selected] = await window.ethereum.request({ method: 'eth_requestAccounts' });
  if (!owner || selected?.toLowerCase() !== owner || await window.ethereum.request({ method: 'eth_chainId' }) !== CHAIN_HEX) {
    throw new Error('The wallet account or network changed. Connect again.');
  }
}

// Some wallets answer 4100 ("not authorized") when the site's connection expired, the wallet is locked or the network
// was never granted. Ask for the connection again right before signing (no pop-up if it is still valid), retry once.
async function authorize() {
  const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
  const picked = (accounts || []).find((a) => a?.toLowerCase() === owner);
  if (!picked) throw new Error('The selected wallet account changed. Switch back to the connected account and try again.');
  return picked;
}
async function send(tx) {
  if (mode === 'takaki') {
    const hash = await takaki.send(tx);
    const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
    return { hash, receipt };
  }
  await sameWallet();
  let from = await authorize();
  let hash;
  // chainId pins the transaction to HSK testnet even if the wallet switches network between the check and the signature
  try {
    hash = await window.ethereum.request({ method: 'eth_sendTransaction', params: [{ ...tx, from, chainId: CHAIN_HEX }] });
  } catch (e) {
    if (Number(e?.code) !== 4100) throw e;
    await ensureChain();
    from = await authorize();
    hash = await window.ethereum.request({ method: 'eth_sendTransaction', params: [{ ...tx, from, chainId: CHAIN_HEX }] });
  }
  const receipt = await client.waitForTransactionReceipt({ hash, timeout: 120_000 });
  return { hash, receipt };
}

function errorText(e) {
  if (Number(e?.code) === 4001) return 'You declined it in the wallet. Nothing was sent.';
  if (Number(e?.code) === 4100) return 'Your wallet has not authorized this site for this account or network. Unlock the wallet and press Connect again.';
  return e?.shortMessage || e?.message || String(e);
}

// ---------- reads ----------
async function refresh() {
  if (!owner) { $('walletLine').textContent = 'Not connected.'; return; }
  const reading = owner;
  try {
    usdtDec ??= Number(await read(dep.usdt, tokenAbi, 'decimals'));
    const [[policy, portfolio], hsk, whsk, usdt, quote] = await Promise.all([
      read(dep.studio, policyAbi, 'state', [owner]), client.getBalance({ address: owner }),
      read(dep.whsk, tokenAbi, 'balanceOf', [owner]), read(dep.usdt, tokenAbi, 'balanceOf', [owner]),
      read(dep.executor, executorAbi, 'previewQuote'),
    ]);
    if (reading !== owner) return; // the trading address changed while this read was out
    const ready = policy.active && same(policy.agent, dep.executor) && same(policy.reporter, dep.reporter);
    const price = Number(quote.dexPrice) / 1e6;
    const wv = Number(formatUnits(whsk, 18)) * price;
    const uv = Number(formatUnits(usdt, usdtDec));
    const weight = wv + uv > 0 ? (wv / (wv + uv)) * 100 : null;
    snap = { policy, ready, turnover: portfolio.turnover, hsk, whsk, usdt, price, weight };
    $('walletLine').innerHTML = '';
    const parts = [
      mode === 'takaki' ? `Takaki's wallet ${short(owner)}` : short(owner),
      `HSK ${fmt(Number(formatUnits(hsk, 18)))}`,
      `WHSK ${fmt(Number(formatUnits(whsk, 18)), 5)}`,
      `USDT ${fmt(uv, 3)}`,
      weight == null ? 'weight —' : `WHSK weight ${fmt(weight, 1)}%`,
      ready ? `used ${formatUnits(portfolio.turnover, 6)} / 20 USDT` : 'strategy not approved yet',
    ];
    $('walletLine').textContent = parts.join(' · ');
    $('connectBtn').title = walletAddr ? 'Press to log in to your wallet again (pick the account again)' : '';
    $('faucet').hidden = mode === 'takaki' || hsk > 0n;
    $('agentEmpty').hidden = mode !== 'takaki' || hsk >= GAS_RESERVE;
    $('approveBtn').textContent = ready ? 'Approve again' : 'Approve the strategy';
    $('policyState').textContent = ready ? `Approved · version ${policy.version} · reference target ${policy.targetBps / 100}%` : 'Not approved yet';
    $('testPrice').textContent = `Testnet pool price ${fmt(price, 2)} USDT per WHSK (arbitrary test liquidity, not the real price)`;
  } catch (e) {
    $('walletLine').textContent = `Could not read the testnet: ${errorText(e)}`;
  } finally { setBusy(busy); }
}

// ---------- strategy approval ----------
async function signPolicy() {
  const target = Math.round(Number($('target').value));
  if (!Number.isInteger(target) || target < 5 || target > 95) throw new Error('The reference target must be a whole number from 5 to 95.');
  const li = log(mode === 'takaki' ? 'Takaki approves the strategy limits on-chain' : 'Approve the strategy · sign in your wallet');
  const { hash, receipt } = await send({ to: dep.studio, value: '0x0', data: encodeFunctionData({ abi: policyAbi, functionName: 'approve', args: [dep.executor, dep.reporter, target * 100, ORDER_CAP, CRASH_BPS] }) });
  li.textContent = receipt.status === 'success' ? 'Strategy approved on-chain' : 'The approval failed on-chain';
  li.className = receipt.status === 'success' ? 'ok' : 'bad';
  linkTx(li, hash);
  if (receipt.status !== 'success') throw new Error('The strategy approval failed on-chain.');
}
async function approvePolicy() {
  if (busy) return;
  setBusy(true);
  $('steps').innerHTML = '';
  try {
    await ensureChain();
    if (mode === 'takaki') await needGas();
    await signPolicy();
    takakiSays(ko() ? '승인 끝! 이제 주문 넣어 봐.' : "Approved! You're set, give me an order.", 'encourage');
  } catch (e) { log(errorText(e), 'bad'); reactError(e); }
  finally { setBusy(false); await refresh(); }
}
async function needGas() {
  if ((await client.getBalance({ address: owner })) < GAS_RESERVE) throw new Error("Takaki's wallet needs test HSK for gas first. Copy its address into the faucet.");
}

// ---------- orders ----------
function orderInput() {
  const side = document.querySelector('input[name=side]:checked')?.value;
  const amount = $('amount').value.trim();
  if (!['buy', 'sell'].includes(side) || !/^\d{1,3}(?:\.\d{1,6})?$/.test(amount)) throw new Error('Pick buy or sell and a USDT amount (up to 6 decimals).');
  const requested = parseUnits(amount, 6);
  if (requested < 10_000n) throw new Error('The smallest order is 0.01 USDT.');
  return { side, sideN: side === 'buy' ? 0 : 1, amount, requested };
}

async function plan({ sideN, requested }) {
  usdtDec ??= Number(await read(dep.usdt, tokenAbi, 'decimals'));
  const q = await read(dep.executor, executorAbi, 'previewQuote');
  const price = BigInt(q.dexPrice);
  if (price <= 0n) throw new Error('Could not read the HSKSwap testnet price. Try again in a moment.');
  // Sell amounts round up so the order's USDT value is never below what was asked (1 USDT stays 1.000000)
  const amountIn = sideN === 0 ? requested * 10n ** BigInt(usdtDec - 6) : (requested * 10n ** 18n + price - 1n) / price;
  const [pd] = await read(dep.executor, executorAbi, 'previewDecision', [owner, sideN, amountIn]);
  return { price, amountIn, decision: Number(pd), tokenIn: sideN === 0 ? dep.usdt : dep.whsk };
}

async function preview() {
  $('steps').innerHTML = '';
  try {
    const o = orderInput();
    const p = await plan(o);
    const ok = p.decision === o.sideN;
    const what = o.sideN === 0 ? `${o.amount} USDT → WHSK` : `${fmt(Number(formatUnits(p.amountIn, 18)), 6)} WHSK → USDT`;
    log(`${o.side === 'buy' ? 'Buy' : 'Sell'} ${what} · the contract says: ${ok ? 'it can run' : DECISIONS[p.decision] || 'held'}`, ok ? 'ok' : 'warn');
    if (!ok && p.decision === 7 && o.sideN === 0) log('Testnet USDT has no faucet. Sell some WHSK first; the USDT you receive can then buy.', 'warn');
    setFace(ok ? 'agree' : 'explaining');
  } catch (e) { log(errorText(e), 'bad'); setFace('confused'); }
}

async function placeOrder() {
  if (busy) return;
  waitingCard = false;
  if (!owner) { log('Connect your wallet, or let Takaki trade with her testnet wallet.', 'bad'); return; }
  if (mode === 'wallet' && !snap?.ready) { log('Approve the strategy first.', 'bad'); return; }
  setBusy(true);
  $('steps').innerHTML = '';
  setFace('explaining', { rest: 0 });
  try {
    await ensureChain();
    flowOwner = owner;
    const o = orderInput();
    if (mode === 'takaki') {
      takaki.startOrder();
      await needGas();
      // Her first order: she approves the same strategy limits on-chain herself
      if (!snap?.ready) {
        await signPolicy();
        await refresh();
        if (!snap?.ready) throw new Error("The strategy approval hasn't shown up on-chain yet. Try again in a moment.");
      }
    }
    const newDeadline = () => BigInt(Math.floor(Date.now() / 1000) + 300); // each signed order gets its own 5 minutes
    const deadline = newDeadline();
    const orderId = toHex(crypto.getRandomValues(new Uint8Array(32)));
    let p = await plan(o);
    // Setup steps, each signed by the user: wrap missing HSK for a sell, then one token approval up to the remaining cap
    for (let step = 0; step < 6; step++) {
      const have = await read(p.tokenIn, tokenAbi, 'balanceOf', [owner]);
      const canRun = p.decision === o.sideN || p.decision === 7;
      if (canRun && have < p.amountIn) {
        if (o.sideN === 0) { await fundBuy(o, p, have, deadline); p = await plan(o); continue; }
        const short = p.amountIn - have;
        if ((await client.getBalance({ address: owner })) < short + GAS_RESERVE) throw new Error(`Not enough test HSK to wrap ${fmt(Number(formatUnits(short, 18)), 6)} HSK plus gas. Get some from the faucet.`);
        const li = log(`Wrap ${fmt(Number(formatUnits(short, 18)), 6)} HSK into WHSK · sign in your wallet`);
        const { hash, receipt } = await send({ to: dep.whsk, value: toHex(short), data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }) });
        if (receipt.status !== 'success') throw new Error('The wrap failed on-chain.');
        li.textContent = 'Wrapped HSK into WHSK'; li.className = 'ok'; linkTx(li, hash);
        p = await plan(o);
        continue;
      }
      const allowed = await read(p.tokenIn, tokenAbi, 'allowance', [owner, dep.executor]);
      if (p.decision === o.sideN && allowed < p.amountIn) {
        // One approval for the rest of the 20 USDT total cap. The executor only ever pulls the amount of an order
        // the owner sends, from the owner's own wallet.
        const left = TOTAL_CAP - snap.turnover;
        const room = o.sideN === 0 ? left * 10n ** BigInt(usdtDec - 6) : ((left * 10n ** 18n + p.price - 1n) / p.price) * 105n / 100n;
        const amount = room > p.amountIn ? room : p.amountIn;
        const li = log(`Let the executor use your ${o.sideN === 0 ? 'USDT' : 'WHSK'} (up to the 20 USDT cap, once) · sign in your wallet`);
        const { hash, receipt } = await send({ to: p.tokenIn, value: '0x0', data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [dep.executor, amount] }) });
        if (receipt.status !== 'success') throw new Error('The token approval failed on-chain.');
        li.textContent = 'Token approval done'; li.className = 'ok'; linkTx(li, hash);
        continue;
      }
      break;
    }
    const held = p.decision !== o.sideN;
    const [, floorOut] = await read(dep.executor, executorAbi, 'previewSwap', [o.sideN, p.amountIn]);
    const args = [snap.policy.version, orderId, o.sideN, p.amountIn, floorOut, newDeadline()];
    await simulate(args);
    const li = log(held ? `The contract will hold this order (${DECISIONS[p.decision]}). Sign to record the hold on-chain; no token moves.` : 'Swap on HSKSwap · sign in your wallet');
    const { hash, receipt } = await send({ to: dep.executor, value: '0x0', gas: SWAP_GAS, data: encodeFunctionData({ abi: executorAbi, functionName: 'swapOrder', args }) });
    if (receipt.status !== 'success') throw new Error('The order transaction failed on-chain. Your tokens did not move.');
    const result = resultText(receipt, o.sideN);
    li.textContent = result;
    li.className = /^(Bought|Sold) on HSKSwap/.test(result) ? 'ok' : 'warn'; // what the chain did, not what we expected
    linkTx(li, hash);
    reactResult(result);
  } catch (e) { log(errorText(e), 'bad'); reactError(e); }
  finally {
    flowOwner = null;
    setBusy(false);
    await refresh();
    setTimeout(refresh, 2500); // the RPC can answer from a block before the swap; read once more
  }
}

// The contract needs each of a wallet's orders to carry a later quote time than the one before. Right after another
// order of ours (the USDT-making sell) the simulation can still see that block: wait for the next block and retry once.
async function simulate(args) {
  const call = () => client.simulateContract({ account: owner, address: dep.executor, abi: executorAbi, functionName: 'swapOrder', args });
  try { return await call(); } catch (e) {
    if (e?.walk?.((x) => x?.data?.errorName === 'InvalidQuote') == null) throw e;
    await new Promise((r) => setTimeout(r, 2200));
    return call();
  }
}

// Testnet USDT has no faucet. When a buy is short of USDT, sell just enough WHSK first (wrapping HSK if needed):
// a real HSKSwap sell through the same executor, inside the same caps. Then the buy runs.
async function fundBuy(o, p, have, deadline) {
  const unit = 10n ** BigInt(usdtDec - 6);
  let fundMicro = (((p.amountIn - have + unit - 1n) / unit) * 104n) / 100n + 1n; // +4%: pool fee, output floor, price moves
  if (fundMicro < 10_000n) fundMicro = 10_000n;
  if (fundMicro > ORDER_CAP) throw new Error('Making enough test USDT for this buy needs a sell above the 5 USDT cap. Try a smaller amount.');
  if (fundMicro + o.requested > TOTAL_CAP - snap.turnover) throw new Error('Not enough of the 20 USDT total cap is left to make USDT for this buy.');
  const fundIn = (fundMicro * 10n ** 18n + p.price - 1n) / p.price;
  const wHave = await read(dep.whsk, tokenAbi, 'balanceOf', [owner]);
  if (wHave < fundIn) {
    const short = fundIn - wHave;
    if ((await client.getBalance({ address: owner })) < short + GAS_RESERVE) throw new Error(`Not enough test HSK to make USDT for this buy (${fmt(Number(formatUnits(short, 18)), 6)} HSK plus gas). Get some from the faucet.`);
    const li = log(`No test USDT yet: wrap ${fmt(Number(formatUnits(short, 18)), 6)} HSK into WHSK to sell for USDT · sign in your wallet`);
    const { hash, receipt } = await send({ to: dep.whsk, value: toHex(short), data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }) });
    if (receipt.status !== 'success') throw new Error('The wrap failed on-chain.');
    li.textContent = 'Wrapped HSK into WHSK'; li.className = 'ok'; linkTx(li, hash);
    return;
  }
  const wAllowed = await read(dep.whsk, tokenAbi, 'allowance', [owner, dep.executor]);
  if (wAllowed < fundIn) {
    const room = (((TOTAL_CAP - snap.turnover) * 10n ** 18n + p.price - 1n) / p.price) * 105n / 100n;
    const li = log('Let the executor use your WHSK (up to the 20 USDT cap, once) · sign in your wallet');
    const { hash, receipt } = await send({ to: dep.whsk, value: '0x0', data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [dep.executor, room > fundIn ? room : fundIn] }) });
    if (receipt.status !== 'success') throw new Error('The token approval failed on-chain.');
    li.textContent = 'Token approval done'; li.className = 'ok'; linkTx(li, hash);
    return;
  }
  const [pd] = await read(dep.executor, executorAbi, 'previewDecision', [owner, 1, fundIn]);
  if (Number(pd) !== 1) throw new Error(`The sell that makes USDT for this buy would not run: ${DECISIONS[Number(pd)] || 'held'}.`);
  const [, floorOut] = await read(dep.executor, executorAbi, 'previewSwap', [1, fundIn]);
  const args = [snap.policy.version, toHex(crypto.getRandomValues(new Uint8Array(32))), 1, fundIn, floorOut, deadline];
  await simulate(args);
  const li = log(`Make test USDT for the buy: sell ${fmt(Number(formatUnits(fundIn, 18)), 6)} WHSK on HSKSwap · sign in your wallet`);
  const { hash, receipt } = await send({ to: dep.executor, value: '0x0', gas: SWAP_GAS, data: encodeFunctionData({ abi: executorAbi, functionName: 'swapOrder', args }) });
  if (receipt.status !== 'success') throw new Error('The USDT-making sell failed on-chain. Your tokens did not move.');
  li.textContent = resultText(receipt, 1); li.className = 'ok'; linkTx(li, hash);
}

function resultText(receipt, sideN) {
  let recorded = null;
  let swapped = null;
  for (const l of receipt.logs) {
    if (!same(l.address, dep.executor)) continue;
    try {
      const ev = decodeEventLog({ abi: executorAbi, ...l });
      if (ev.eventName === 'OrderRecorded') recorded = ev.args;
      if (ev.eventName === 'SwapExecuted') swapped = ev.args;
    } catch { /* other events */ }
  }
  if (swapped) {
    const inDec = sideN === 0 ? usdtDec : 18;
    const outDec = sideN === 0 ? 18 : usdtDec;
    return `${sideN === 0 ? 'Bought' : 'Sold'} on HSKSwap: ${fmt(Number(formatUnits(swapped.amountIn, inDec)), 6)} ${sideN === 0 ? 'USDT' : 'WHSK'} → ${fmt(Number(formatUnits(swapped.amountOut, outDec)), 6)} ${sideN === 0 ? 'WHSK' : 'USDT'}`;
  }
  return recorded ? `Recorded on-chain: ${DECISIONS[Number(recorded.decision)] || 'held'}` : 'Confirmed on-chain';
}

// ---------- Takaki: the same art and face names as the lounge ----------
// Two stacked layers cross-fade between expressions. Every face is decoded before it is shown, so a swap never flashes.
const ART = 'img/takaki/';
const art = new Map(); // face → Promise<boolean> (loaded and decoded)
function loadFace(f) {
  if (!art.has(f)) {
    art.set(f, new Promise((resolve) => {
      const im = new Image();
      im.onload = () => Promise.resolve(im.decode?.()).catch(() => {}).then(() => resolve(true));
      im.onerror = () => resolve(false);
      im.src = `${ART}${f}.webp`;
    }));
  }
  return art.get(f);
}
let faceNow = 'hello';
let faceTurn = 0;
let restTimer = null;
/** Shows an expression. rest: back to idle after that many ms (0 = stay). */
async function setFace(face, { rest = 8000 } = {}) {
  const f = FACES.includes(face) ? face : 'idle';
  clearTimeout(restTimer);
  if (rest) restTimer = setTimeout(() => setFace('idle', { rest: 0 }), rest);
  if (f === faceNow) return;
  const turn = ++faceTurn;
  if (!(await loadFace(f)) || turn !== faceTurn) return;
  faceNow = f;
  const [a, b] = $('tkFace').querySelectorAll('.layer');
  const front = a.classList.contains('on') ? a : b;
  const back = front === a ? b : a;
  back.src = `${ART}${f}.webp`;
  back.classList.add('on');
  front.classList.remove('on');
}
// A blink every few seconds while she is idle (an instant swap, not a fade)
function blinkLater() {
  setTimeout(async () => {
    const front = $('tkFace').querySelector('.layer.on');
    if (faceNow === 'idle' && !document.hidden && front && await loadFace('blink') && faceNow === 'idle') {
      front.src = `${ART}blink.webp`;
      setTimeout(() => { if (faceNow === 'idle') front.src = `${ART}idle.webp`; }, 140);
    }
    blinkLater();
  }, 3200 + Math.random() * 3000);
}
const STATE_TEXT = { online: 'online', listening: 'listening', thinking: 'thinking', talking: 'talking' };
function setState(s) {
  const el = $('tkState');
  el.dataset.s = s;
  el.lastChild.textContent = STATE_TEXT[s] || s;
  $('tkFace').classList.toggle('talk', s === 'talking');
}
let lastUserText = '';
const ko = () => /[가-힣]/.test(lastUserText) || (!lastUserText && (navigator.language || '').toLowerCase().startsWith('ko'));
/** A line from Takaki that the page writes itself (an order result), kept in the history so she knows it later. */
function takakiSays(text, face) {
  bubble(text, 'agent');
  history.push({ role: 'assistant', content: `[${face}] ${text}` });
  setFace(face);
}
function reactResult(text) {
  if (/^(Bought|Sold) on HSKSwap/.test(text)) {
    takakiSays(ko() ? `체결됐어! ${text.replace(/^(Bought|Sold) on HSKSwap: /, '')}` : `Done, it went through. ${text.replace(/^(Bought|Sold) on HSKSwap: /, '')}.`, 'happy');
    return;
  }
  const why = text.replace(/^Recorded on-chain: /, '');
  takakiSays(ko() ? `컨트랙트가 멈췄어: ${why}. 토큰은 안 움직였어.` : `The contract held it: ${why}. No tokens moved.`, 'explaining');
}
function reactError(e) {
  if (Number(e?.code) === 4001) { takakiSays(ko() ? '알겠어, 취소했어. 아무것도 안 보냈어.' : 'Okay, cancelled. Nothing was sent.', 'understood'); return; }
  // In Takaki mode the visitor is watching the chat, not a wallet pop-up: say what stopped it
  if (mode === 'takaki') { const why = errorText(e).slice(0, 180); takakiSays(ko() ? `어, 안 됐어. ${why}` : `Hmm, that didn't go through. ${why}`, 'apology'); return; }
  setFace('apology');
}

// ---------- talk to the agent (typed or spoken) ----------
// The order parser runs here first (the same one the lounge characters use), so a plain order fills the card at once.
// Everything also goes to the agent (/api/chat), which can propose a card with an [ORDER side amount] tag.
const history = [];
let chatting = false;

let lastAmount = null; // the last order amount on this page, for "sell what I just bought"
function sized(intent) {
  if (!intent.portion) return intent;
  let amount = 1;
  let defaulted = true;
  if (intent.portion === 'last') { if (lastAmount) { amount = lastAmount; defaulted = false; } } else if (snap) {
    const base = intent.side === 'sell' ? Number(formatUnits(snap.whsk, 18)) * snap.price : (usdtDec == null ? 0 : Number(formatUnits(snap.usdt, usdtDec)));
    const raw = Math.floor(base * (intent.portion === 'half' ? 0.5 : 1) * 0.99 * 100) / 100; // 1% room for price moves
    if (raw >= 0.01) { amount = raw > 5 ? 4.9 : raw; defaulted = false; } // exactly 5 can tip over the cap if the price ticks up
  }
  return { ...intent, amount, defaulted };
}
function fillCard({ side, amount, defaulted = false }, { auto = false } = {}) {
  lastAmount = amount;
  document.querySelector(`input[name=side][value=${side}]`).checked = true;
  $('amount').value = String(amount);
  $('cmdNote').textContent = `Order card: ${side} ${amount} USDT of WHSK${defaulted ? ' (no amount given, so 1 USDT)' : ''}. ${mode === 'takaki' ? (auto ? 'Takaki is sending it.' : 'Say "go" and Takaki sends it.') : 'Check it, then press Sign & send.'}`;
}

function orderTag(text) {
  const m = /\[ORDER (buy|sell) (\d{1,3}(?:\.\d{1,6})?)\]\s*$/i.exec(String(text ?? ''));
  if (!m) return null;
  const amount = Number(m[2]);
  return amount >= 0.01 && amount <= 100 ? { side: m[1].toLowerCase(), amount } : null;
}
const stripTag = (text) => text.replace(/\s*\[ORDER[^\]]*\]?\s*$/i, '').trim();

function bubble(text, who) {
  const p = document.createElement('p');
  p.className = `msg ${who}`;
  p.textContent = text;
  $('chatLog').append(p);
  $('chatLog').scrollTop = $('chatLog').scrollHeight;
  return p;
}

function walletSnapshot() {
  if (!owner || !snap) return { connected: false };
  return {
    connected: true, approved: snap.ready,
    hsk: Number(formatUnits(snap.hsk, 18)), whsk: Number(formatUnits(snap.whsk, 18)), usdt: usdtDec == null ? null : Number(formatUnits(snap.usdt, usdtDec)),
    weight: snap.weight == null ? null : Math.round(snap.weight * 10) / 10, used: Number(formatUnits(snap.turnover, 6)),
    testPrice: snap.price, takaki: mode === 'takaki',
  };
}

async function talk(text) {
  text = text.replace(/\s+/g, ' ').trim();
  if (!text || chatting) return;
  // Takaki mode: "go" / "no" to the card she proposed is answered here, without a model call
  if (mode === 'takaki' && waitingCard && (sayGo(text) || sayNo(text))) {
    $('cmd').value = '';
    lastUserText = text;
    bubble(text, 'user');
    history.push({ role: 'user', content: text });
    waitingCard = false;
    if (sayNo(text)) { takakiSays(ko() ? '알겠어, 안 보낼게.' : "Okay, I'll leave it.", 'understood'); return; }
    if (busy) { takakiSays(ko() ? '잠깐, 아직 앞 주문 처리 중이야. 끝나면 보내기 눌러 줘.' : "Hang on, I'm still on the last order. Press Send when it's done.", 'thinking'); return; }
    takakiSays(ko() ? '보낼게!' : 'Sending it!', 'happy');
    placeOrder();
    return;
  }
  chatting = true;
  $('cmdBtn').disabled = true;
  $('cmd').value = '';
  lastUserText = text;
  bubble(text, 'user');
  const mine = { role: 'user', content: text };
  history.push(mine);
  setState('listening');
  setFace('listening', { rest: 0 });
  const ponder = setTimeout(() => { setState('thinking'); setFace('thinking', { rest: 0 }); }, 450);
  let face = null;
  const asking = /\?\s*$/.test(text) || /^(?:is|are|should|shall|can|could|would|will|do|does|did|what|how|why|when|where|which)\b/i.test(text);
  const parsed = asking ? null : hskIntent(text, { unnamed: true });
  const local = parsed?.kind === 'hsk_order' ? sized(parsed) : null;
  // Takaki mode: an order with a clear side and amount runs at once (the lounge's rule); anything else waits for "go"
  // (only when her wallet has gas: otherwise the reply tells the visitor to use the faucet instead of "sending now")
  const auto = mode === 'takaki' && !!local && !local.defaulted && !busy && !!snap && snap.hsk >= GAS_RESERVE;
  if (local) fillCard(local, { auto });
  if (auto) placeOrder();
  else if (mode === 'takaki' && local) waitingCard = true;
  const out = bubble('…', 'agent');
  let reply = '';
  try {
    const r = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: history.slice(-12), wallet: walletSnapshot(), market: marketForAgent(), card: local ? { side: local.side, amount: local.amount, portion: local.portion || null, defaulted: !!local.defaulted, auto } : null }) });
    if (!r.ok || !r.body) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error || "Takaki couldn't answer just now.");
    }
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      reply += dec.decode(value, { stream: true });
      const said = readFace(stripTag(reply));
      if (said.text) { clearTimeout(ponder); setState('talking'); }
      if (said.face && said.face !== face) { face = said.face; setFace(face, { rest: 0 }); }
      out.textContent = said.text || '…';
      $('chatLog').scrollTop = $('chatLog').scrollHeight;
    }
    const left = r.headers.get('x-messages-left');
    if (left != null && Number(left) <= 5) $('cmdNote').textContent = `${left} messages left today.`;
    const tag = orderTag(reply);
    if (tag && !local && !asking) { fillCard(tag); if (mode === 'takaki') waitingCard = true; } // a question never fills the card
    out.textContent = readFace(stripTag(reply)).text || '…';
    history.push({ role: 'assistant', content: stripTag(reply) });
    setFace(face || ((tag || local) && !asking ? 'question' : 'happy'));
  } catch (e) {
    out.textContent = e.message;
    out.classList.add('err');
    const at = history.lastIndexOf(mine); // keep the history alternating; the visitor can just ask again
    if (at >= 0) history.splice(at, 1);
    setFace('apology');
  } finally {
    clearTimeout(ponder);
    setState('online');
    chatting = false;
    $('cmdBtn').disabled = busy;
  }
}

function listen() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) { $('cmdNote').textContent = 'This browser has no speech recognition. Type instead.'; return; }
  const r = new SR();
  r.lang = (navigator.language || 'en-US').toLowerCase().startsWith('ko') ? 'ko-KR' : 'en-US';
  r.interimResults = false;
  $('cmdNote').textContent = 'Listening…';
  r.onresult = (ev) => { talk(ev.results[0][0].transcript); };
  r.onerror = () => { $('cmdNote').textContent = 'Could not hear that. Type instead.'; };
  r.onend = () => { if (!chatting) { setState('online'); setFace('idle', { rest: 0 }); } };
  r.start();
  setState('listening');
  setFace('listening', { rest: 0 });
}

// ---------- live HSKSwap (mainnet, read-only) ----------
const market = createHskMarket({ fetchImpl: null, log: { warn() {} } });
let lastMarket = null; // also sent with each chat message: HSK RPCs refuse the Worker, so the agent reads it from here
function marketForAgent() {
  const m = lastMarket;
  if (!m?.dex || Date.now() - m.at > 120_000) return null;
  return {
    price: m.dex.price, whsk: m.dex.whsk, usdt: m.dex.usdt, changeBps: m.twap1h?.changeBps ?? null,
    impact: (m.impact || []).map(({ usd, buyBps, sellBps }) => ({ usd, buyBps, sellBps })),
    oracle: m.oracle ? { price: m.oracle.price, ageSec: m.oracle.ageSec, stale: m.oracle.stale } : null,
  };
}
async function loadMarket() {
  try {
    const m = await market.view({ maxAgeMs: 25_000 });
    lastMarket = m;
    $('mkPrice').textContent = `${fmt(m.dex.price, 4)} USDT`;
    const ch = m.twap1h?.changeBps;
    $('mkChange').textContent = Number.isFinite(ch) ? `${ch > 0 ? '+' : ''}${(ch / 100).toFixed(2)}% vs pool 1-hour average` : '1-hour average unavailable';
    $('mkChange').className = ch > 0 ? 'up' : ch < 0 ? 'down' : '';
    const k = m.impact?.find((x) => x.usd === 1000);
    $('mkSlip').textContent = k ? `${(k.buyBps / 100).toFixed(2)}% buy · ${(k.sellBps / 100).toFixed(2)}% sell` : '—';
    const short = (v) => (Number.isFinite(v) ? v.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 }) : '—');
    $('mkPool').textContent = `${short(m.dex.whsk)} WHSK + ${short(m.dex.usdt)} USDT`;
    $('mkPool').title = `${fmt(m.dex.whsk, 0)} WHSK + ${fmt(m.dex.usdt, 0)} USDT`;
    const mins = m.oracle ? Math.round(m.oracle.ageSec / 60) : 0;
    $('mkOracle').textContent = m.oracle ? `${fmt(m.oracle.price, 4)} USD · ${mins < 90 ? `${mins} min` : `${Math.round(mins / 60)} h`} ago` : 'unavailable';
    $('mkOracle').title = m.oracle?.stale ? 'The APRO feed updates on 0.5% moves, so it can be hours old. Shown as a reference only.' : '';
  } catch {
    $('mkPrice').textContent = 'unavailable';
  }
}

// ---------- wire up ----------
$('connectBtn').addEventListener('click', connect);
$('approveBtn').addEventListener('click', approvePolicy);
$('previewBtn').addEventListener('click', () => { if (owner) preview(); });
$('sendBtn').addEventListener('click', placeOrder);
$('cmdForm').addEventListener('submit', (e) => { e.preventDefault(); talk($('cmd').value); });
$('micBtn').addEventListener('click', listen);
$('agentBtn').addEventListener('click', () => (mode === 'takaki' ? null : useTakaki()));
$('useWallet').addEventListener('click', useWallet);
$('forgetAgent').addEventListener('click', forgetTakaki);
$('copyAgent').addEventListener('click', copyTakaki);
$('fundAgent').addEventListener('click', fundTakaki);
$('agentFaucet').href = FAUCET;
$('agentFaucet').addEventListener('click', () => { navigator.clipboard?.writeText(takaki.address || '').catch(() => {}); });
$('faucet').href = FAUCET;
for (const [id, addr] of [['aStudio', dep.studio], ['aExecutor', dep.executor], ['aReporter', dep.reporter]]) {
  const a = $(id); a.href = `${EXPLORER}/address/${addr}`; a.textContent = addr;
}
setBusy(false);
loadMarket();
setInterval(() => { if (!document.hidden) loadMarket(); }, 30_000);

// Takaki: greet, then idle with blinks; load the other faces once the page is up
{
  const first = $('tkFace').querySelector('.layer.on');
  const noArt = () => $('tkFace').classList.add('noart'); // the art is not in the code repository, only on the demo site
  if (first.complete && !first.naturalWidth) noArt(); else first.addEventListener('error', noArt, { once: true });
  setTimeout(() => setFace('idle', { rest: 0 }), 3500);
  setTimeout(() => FACES.forEach(loadFace), 1200);
  blinkLater();
}

// Section links: highlight the section in view (the order card sits beside Takaki on wide screens)
{
  const links = [...document.querySelectorAll('.nav-a[href^="#"], .bottom-nav a')];
  const mark = (id) => links.forEach((a) => a.classList.toggle('on', a.getAttribute('href') === `#${id}`));
  links.forEach((a) => a.addEventListener('click', () => mark(a.getAttribute('href').slice(1))));
  const wide = matchMedia('(min-width: 901px)').matches;
  const ids = wide ? ['lounge', 'how', 'evidence'] : ['lounge', 'order', 'how', 'evidence'];
  const seen = new Set();
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? seen.add(e.target.id) : seen.delete(e.target.id);
    const id = [...ids].reverse().find((x) => seen.has(x));
    if (id) mark(id);
  }, { rootMargin: '-35% 0px -55% 0px' });
  ids.forEach((id) => io.observe($(id)));
}
paintMode();
if (mode === 'takaki') { setBusy(false); refresh(); }
if (window.ethereum?.request) {
  window.ethereum.request({ method: 'eth_accounts' }).then(async ([a]) => {
    if (!a) return;
    walletAddr = a.toLowerCase();
    watchWallet();
    paintMode();
    if (mode !== 'wallet') return;
    owner = walletAddr;
    setBusy(false);
    if (await window.ethereum.request({ method: 'eth_chainId' }) === CHAIN_HEX) refresh();
    else $('walletLine').textContent = 'Connected wallet is on another network. Press Connect to switch to HSK testnet.';
  }).catch(() => {});
}
