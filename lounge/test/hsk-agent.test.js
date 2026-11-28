// HSK 테스트넷 에이전트 지갑(lib/hsk-agent.js): 키 파일 · 켜기/끄기 · 단계 자동 서명 · 체인/주소 지킴 · 한 번에 하나
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHskAgent, loadAgentAccount, AGENT_CHAIN_ID, AGENT_RATE } from '../lib/hsk-agent.js';
import { createHskCards } from '../lib/hsk-cards.js';
import deployment from '../lib/hsk-testnet-deployment.json' with { type: 'json' };

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hsk-agent-'));
const ACCOUNT = { address: '0x00000000000000000000000000000000000000aa' };
const OWNER = ACCOUNT.address;

function fakes({ ready = true, gas = '0.1', steps = ['wrap', 'approve', 'fund'], chainId = AGENT_CHAIN_ID, badTo = false } = {}) {
  const sent = [];
  let i = 0;
  let isReady = ready;
  let whskNow = '0';
  let usdtNow = '0';
  const hsk = {
    async state() { return { ready: isReady, version: '1', gas, whsk: whskNow, usdt: usdtNow, turnover: '0', target: 30, price: 54 }; },
    async prepare(body) {
      if (body.action === 'policy') return { transaction: { from: OWNER, to: deployment.studio, data: '0x01', value: '0x0' } };
      const step = steps[i++];
      if (step) return { step, stepText: `${step} 단계`, transaction: { from: OWNER, to: badTo ? '0x0000000000000000000000000000000000000bad' : step === 'fund' ? deployment.executor : deployment.whsk, data: '0x02', value: step === 'wrap' ? '0x10' : '0x0' } };
      return { step: 'swap', held: null, transaction: { from: OWNER, to: deployment.executor, data: '0x03', value: '0x0', gas: '0x7a120' } };
    },
    async receipt({ hash }) { return { status: 'confirmed', hash, decision: 0, amount: '1', message: '테스트넷 HSKSwap 매수 완료 · 1 USDT → 0.0184 WHSK' }; },
  };
  const publicClient = {
    async getChainId() { return chainId; },
    async readContract() { return 0n; }, // 사용 승인 없음
    async waitForTransactionReceipt({ hash }) {
      const tx = sent.find((t) => t.hash === hash);
      if (tx?.to === deployment.studio) isReady = true;
      if (tx?.to === deployment.whsk && tx.value > 0n) whskNow = String(Number(tx.value) / 1e18);
      return { status: 'success', transactionHash: hash };
    },
  };
  const walletClient = {
    async sendTransaction(tx) {
      const hash = `0x${String(sent.length + 1).padStart(64, '0')}`;
      sent.push({ ...tx, hash });
      return hash;
    },
  };
  return { hsk, publicClient, walletClient, sent };
}
const card = { side: 'buy', amount: '1', id: `0x${'ab'.repeat(32)}`, expiresAt: Date.now() + 300_000 };

test('키 파일: 처음엔 만들고(0600) 다음엔 같은 주소 · 모양이 이상하면 거절', () => {
  const dir = tmp();
  const file = path.join(dir, 'hsk-agent.key');
  const a = loadAgentAccount(file);
  assert.match(a.address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(loadAgentAccount(file).address, a.address);
  assert.equal(loadAgentAccount(path.join(dir, 'none.key'), { create: false }), null);
  fs.writeFileSync(path.join(dir, 'bad.key'), 'not-a-key');
  assert.throws(() => loadAgentAccount(path.join(dir, 'bad.key')), /모양/);
});

test('꺼져 있으면 주문을 받지 않는다 · 켜기/끄기는 파일에 남는다', async () => {
  const dir = tmp();
  const f = fakes();
  const stateFile = path.join(dir, 'hsk-agent.json');
  const agent = createHskAgent({ ...f, account: ACCOUNT, stateFile, sleep: async () => {} });
  await assert.rejects(agent.run(card), (e) => e.code === 'agent_off');
  assert.equal(f.sent.length, 0);
  assert.equal(agent.setMode(true), true);
  assert.equal(createHskAgent({ ...fakes(), account: ACCOUNT, stateFile }).isOn(), true, '다시 띄워도 켜짐');
});

test('켜져 있으면 준비 단계(바꾸기·승인·USDT 만들기)와 스왑까지 직접 서명해 끝낸다 · 전략 승인도 알아서', async () => {
  const f = fakes({ ready: false });
  const agent = createHskAgent({ ...f, account: ACCOUNT, sleep: async () => {} });
  agent.setMode(true);
  const seen = [];
  const sentAt = [];
  const r = await agent.run(card, { onStep: (s) => (s.sent ? sentAt.push(`${s.step}:${s.hash}`) : seen.push(`${s.step}${s.done ? '✓' : ''}`)) });
  assert.equal(r.status, 'confirmed');
  assert.match(r.message, /매수 완료/);
  assert.deepEqual(f.sent.map((t) => t.to), [deployment.studio, deployment.whsk, deployment.whsk, deployment.executor, deployment.executor]);
  assert.equal(f.sent.at(-1).gas, 0x7a120n);
  assert.equal(f.sent[1].value, 0x10n);
  assert.deepEqual(seen, ['policy', 'policy✓', 'wrap', 'wrap✓', 'approve', 'approve✓', 'fund', 'fund✓', 'swap', 'swap✓']);
  // 보낸 순간(영수증 전) 해시를 먼저 알린다 — 화면이 바로 탐색기 링크를 띄운다
  assert.deepEqual(sentAt.map((x) => x.split(':')[0]), ['wrap', 'approve', 'fund', 'swap']);
  assert.ok(sentAt.every((x) => /:0x[0-9a-f]{64}$/.test(x)));
});

test('HSK 테스트넷이 아니거나, 정해진 계약이 아닌 주소면 아무것도 보내지 않는다 · 가스가 없으면 알린다', async () => {
  const main = fakes({ chainId: 177 });
  const a = createHskAgent({ ...main, account: ACCOUNT, sleep: async () => {} });
  a.setMode(true);
  await assert.rejects(a.run(card), /테스트넷이 아니라/);
  assert.equal(main.sent.length, 0);
  const bad = fakes({ badTo: true });
  const b = createHskAgent({ ...bad, account: ACCOUNT, sleep: async () => {} });
  b.setMode(true);
  await assert.rejects(b.run(card), /보낼 수 없는 주소/);
  assert.equal(bad.sent.length, 0);
  const empty = fakes({ gas: '0' });
  const c = createHskAgent({ ...empty, account: ACCOUNT, sleep: async () => {} });
  c.setMode(true);
  await assert.rejects(c.run(card), (e) => e.code === 'need_gas' && e.message.includes(OWNER));
});

test('한 번에 하나: 앞 주문이 도는 동안 온 주문은 거절', async () => {
  const f = fakes();
  let release;
  const slow = { ...f.publicClient, waitForTransactionReceipt: (x) => new Promise((r) => { release = () => r(f.publicClient.waitForTransactionReceipt(x)); }) };
  const agent = createHskAgent({ ...f, publicClient: slow, account: ACCOUNT, sleep: async () => {} });
  agent.setMode(true);
  const first = agent.run(card);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(agent.busy(), true);
  await assert.rejects(agent.run({ ...card, id: `0x${'cd'.repeat(32)}` }), (e) => e.code === 'agent_busy');
  // 앞 주문을 끝까지 흘려보낸다
  for (let k = 0; k < 10 && agent.busy(); k++) { release?.(); await new Promise((r) => setTimeout(r, 5)); }
  assert.equal((await first).status, 'confirmed');
});

test('워밍업: 전략 승인 → 사용 승인 둘 → HSK 바꾸기(가스 몫은 남김) → USDT 미리 만들기 매도', async () => {
  const f = fakes({ ready: false, steps: [] });
  const agent = createHskAgent({ ...f, account: ACCOUNT, sleep: async () => {} });
  await assert.rejects(agent.warmup(), (e) => e.code === 'agent_off');
  agent.setMode(true);
  const r = await agent.warmup();
  assert.equal(r.ok, true);
  assert.deepEqual(f.sent.map((t) => t.to), [deployment.studio, deployment.whsk, deployment.usdt, deployment.whsk, deployment.executor]);
  // 바꾼 HSK: (2.5 + 2) USDT 어치 / 54 × 1.03, 가스 0.015 는 남긴다
  const wrapped = Number(f.sent[3].value) / 1e18;
  assert.ok(Math.abs(wrapped - Math.min((4.5 / 54) * 1.03, 0.1 - 0.015)) < 1e-6, String(wrapped));
  assert.ok(wrapped <= 0.1 - 0.015);
});

test('11-28 검수: 워밍업은 주문 뒤에도 다시 돌 수 있다 · 끄면 다음 거래 전에 멈춘다 · 비상 정지 · 10분 12번', async () => {
  // 주문으로 전략 버전을 기억한 뒤에도 워밍업이 가격을 읽는다(예전: "풀 가격을 못 읽었어요")
  const f = fakes({ steps: [] });
  const agent = createHskAgent({ ...f, account: ACCOUNT, sleep: async () => {} });
  agent.setMode(true);
  await agent.run(card);
  assert.equal((await agent.warmup()).ok, true);
  // 도는 중에 끄면 다음 거래를 보내기 전에 멈춘다
  const g = fakes({ steps: ['wrap', 'approve'] });
  const b = createHskAgent({ ...g, account: ACCOUNT, sleep: async () => {} });
  b.setMode(true);
  await assert.rejects(b.run({ ...card, id: `0x${'11'.repeat(32)}` }, { onStep: (x) => { if (x.step === 'wrap' && x.done) b.setMode(false); } }), (e) => e.code === 'agent_off');
  assert.equal(g.sent.length, 1, '바꾸기 하나만 나가고 멈춘다');
  // 비상 정지
  const h = fakes({ steps: [] });
  const c = createHskAgent({ ...h, account: ACCOUNT, sleep: async () => {} });
  c.setMode(true);
  await assert.rejects(c.run(card, { shouldStop: () => true }), (e) => e.code === 'stopped');
  assert.equal(h.sent.length, 0);
  // 횟수 상한
  const r = fakes({ steps: [] });
  const d = createHskAgent({ ...r, account: ACCOUNT, sleep: async () => {} });
  d.setMode(true);
  for (let k = 0; k < AGENT_RATE.max; k++) await d.run({ ...card, id: `0x${String(k).padStart(64, '0')}` });
  await assert.rejects(d.run({ ...card, id: `0x${'ee'.repeat(32)}` }), (e) => e.code === 'agent_rate');
});

test('11-28 검수: 방금 끝낸 준비 단계가 또 오면(체인 읽기가 늦음) 다시 서명하지 않고 기다린다', async () => {
  const f = fakes({ steps: ['wrap', 'wrap', 'wrap', 'approve'] }); // 바꾸기가 두 번 더 낡은 답으로 온다
  const agent = createHskAgent({ ...f, account: ACCOUNT, sleep: async () => {} });
  agent.setMode(true);
  const r = await agent.run(card);
  assert.equal(r.status, 'confirmed');
  assert.deepEqual(f.sent.map((t) => (t.value > 0n ? 'wrap' : t.to === deployment.executor ? 'swap' : 'approve')), ['wrap', 'approve', 'swap']);
});

test('주문 카드 장부: 음성이 만든 카드만 · 한 번만 · 분명한 주문이 아니면 "응"이나 버튼 뒤에 · 만료', () => {
  let t = 1_000_000;
  const cards = createHskCards({ now: () => t });
  const id = (c) => `0x${c.repeat(32)}`;
  assert.deepEqual(cards.take(id('aa')), { error: 'unknown' });
  cards.issue({ id: id('aa'), side: 'buy', amount: 1, expiresAt: t + 300_000, auto: true });
  assert.equal(cards.take(id('aa')).card.side, 'buy');
  assert.deepEqual(cards.take(id('aa')), { error: 'unknown' }, '한 번만');
  cards.issue({ id: id('bb'), side: 'sell', amount: 2, expiresAt: t + 300_000, auto: false });
  assert.deepEqual(cards.take(id('bb')), { error: 'unconfirmed' });
  assert.equal(cards.take(id('bb'), { clicked: true }).card.amount, 2, '버튼');
  cards.issue({ id: id('cc'), side: 'sell', amount: 2, expiresAt: t + 300_000, auto: false });
  cards.confirm(id('cc'));
  assert.ok(cards.take(id('cc')).card, '"응"');
  cards.issue({ id: id('dd'), side: 'buy', amount: 1, expiresAt: t + 1000, auto: true });
  t += 2000;
  assert.deepEqual(cards.take(id('dd')), { error: 'expired' });
  assert.equal(cards.issue({ id: 'nope' }), false);
});
