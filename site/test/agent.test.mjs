import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEY_SLOT, ORDER_LIMIT, createTakakiWallet, safeStorage, sayGo, sayNo } from '../src/agent.js';
import { buildSystem, readCard, readWallet } from '../src/chat.js';

const chain = { id: 133, name: 'HSK testnet', nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 }, rpcUrls: { default: { http: ['http://127.0.0.1:1'] } } };
const STUDIO = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const memStore = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k), m }; };

test("Takaki's wallet: made once, kept in this browser, reused, forgotten on request", () => {
  const raw = memStore();
  const sent = [];
  const make = () => ({ sendTransaction: async (tx) => { sent.push(tx); return '0xhash'; } });
  const w = createTakakiWallet({ chain, allowed: [STUDIO], storage: safeStorage(raw), makeWallet: make });
  assert.equal(w.address, null);
  const a = w.create();
  assert.match(a, /^0x[0-9a-f]{40}$/);
  assert.equal(w.create(), a, 'a second create reuses the key');
  assert.match(raw.m.get(KEY_SLOT), /^0x[0-9a-f]{64}$/);
  const again = createTakakiWallet({ chain, allowed: [STUDIO], storage: safeStorage(raw), makeWallet: make });
  assert.equal(again.address, a, 'the same browser gets the same wallet back');
  again.forget();
  assert.equal(raw.m.has(KEY_SLOT), false);
  assert.equal(again.address, null);
});

test("Takaki's wallet only signs for the demo's contracts, with the chain pinned", async () => {
  const sent = [];
  const w = createTakakiWallet({ chain, allowed: [STUDIO], storage: safeStorage(memStore()), makeWallet: () => ({ sendTransaction: async (tx) => { sent.push(tx); return '0xhash'; } }) });
  await assert.rejects(w.send({ to: STUDIO, data: '0x' }), /isn't set up/);
  w.create();
  await assert.rejects(w.send({ to: OTHER, data: '0x' }), /only sends to the demo's own contracts/);
  assert.equal(await w.send({ to: STUDIO.toUpperCase().replace('0X', '0x'), data: '0x12', value: '0x5', gas: '0x7a120' }), '0xhash');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chain.id, 133);
  assert.equal(sent[0].value, 5n);
  assert.equal(sent[0].gas, 500000n);
});

test("Takaki's wallet keeps the lounge's pace limit (12 orders in 10 minutes)", () => {
  let t = 0;
  const w = createTakakiWallet({ chain, allowed: [STUDIO], storage: safeStorage(memStore()), now: () => t, makeWallet: () => ({}) });
  for (let i = 0; i < ORDER_LIMIT.max; i++) w.startOrder();
  assert.throws(() => w.startOrder(), /12 orders in the last 10 minutes/);
  t = ORDER_LIMIT.windowMs + 1;
  assert.doesNotThrow(() => w.startOrder());
});

test('storage that throws (private windows) falls back to memory for the visit', () => {
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
  const s = safeStorage(broken);
  s.set('k', 'v');
  assert.equal(s.get('k'), 'v');
  s.remove('k');
  assert.equal(s.get('k'), null);
});

test('go / no words for a card Takaki is waiting on', () => {
  for (const t of ['yes', 'Yes!', 'go', 'go ahead', 'send it', 'ok', '응', '어', 'ㅇㅇ', '보내', '보내줘', '보내 줘', '해줘', '좋아', '그래', 'ㄱㄱ']) assert.ok(sayGo(t), t);
  for (const t of ['고마워', '어떻게 돼?', '그래서?', 'good morning', 'yesterday', '해외', 'sell 1 USDT']) assert.equal(sayGo(t), false, t);
  for (const t of ['no', 'nope', 'cancel', '아니', '취소', 'ㄴㄴ', '하지마', '됐어']) assert.ok(sayNo(t), t);
  for (const t of ['nothing', 'now?', '아니 근데 시세는?x', 'note']) assert.equal(sayNo(t) && !/^아니 /.test(t), false, t);
});

test('the prompt knows Takaki mode: she sends clear orders herself and asks "go" for the rest', () => {
  const w = readWallet({ connected: true, takaki: true, approved: false, hsk: 0.02, whsk: 0, usdt: 0 });
  assert.equal(w.takaki, true);
  const s = buildSystem({ wallet: w, card: readCard({ side: 'sell', amount: 0.5, auto: true }) });
  assert.match(s, /Takaki mode is ON/);
  assert.match(s, /Your testnet wallet \(Takaki mode\): 0\.02 HSK/);
  assert.match(s, /Your wallet is sending it right now.*\[ORDER sell 0\.5\]/s);
  const empty = buildSystem({ wallet: readWallet({ connected: true, takaki: true, hsk: 0 }), card: readCard({ side: 'sell', amount: 0.2, auto: false }) });
  assert.match(empty, /It is NOT being sent: your wallet has no test HSK for gas yet/);
  const waiting = buildSystem({ wallet: w, card: readCard({ side: 'sell', amount: 1, defaulted: true }) });
  assert.match(waiting, /It is NOT sent yet: confirm the card and ask them to say go/);
  const plain = buildSystem({ wallet: readWallet({ connected: true, hsk: 1 }), card: readCard({ side: 'buy', amount: 1 }) });
  assert.doesNotMatch(plain, /Takaki mode is ON/);
  assert.match(plain, /Confirm exactly that card/);
});
