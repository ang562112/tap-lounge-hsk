// HSK 테스트넷(lib/hsk-testnet.js): 주문 = HSKSwap 실제 스왑. 준비 거래(WHSK 바꾸기 · 토큰 사용 승인) → swapOrder, 영수증에서 넣은 양 → 받은 양.
// 11-28 스튜디오 v3 + 실행 계약 v4: 방향은 말한 그대로, 계약은 한도·급락·가격 검사·잔고만 본다(가짜 체인도 그렇게 판단한다)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAbiParameters, encodeEventTopics, encodeFunctionData, decodeFunctionData, parseAbi } from 'viem';
import { createHskTestnet } from '../lib/hsk-testnet.js';
import deployment from '../lib/hsk-testnet-deployment.json' with { type: 'json' };
import v2Abi from '../lib/hsk-testnet-v2-abi.json' with { type: 'json' };

const OWNER = '0x1111111111111111111111111111111111111111';
const NOW = Date.UTC(2026, 10, 27, 9, 0, 0);
const E18 = 10n ** 18n;
const PRICE = 54_211_335n; // 마이크로 USDT per WHSK(테스트넷 실측 근처)
const ceilDiv = (a, b) => (a + b - 1n) / b;
const SELL_1 = ceilDiv(1_000_000n * E18, PRICE); // 1 USDT 어치 WHSK(올림 — 체인에 1.000000 으로 남는다)
const tokenAbi = parseAbi(['function approve(address, uint256) returns (bool)', 'function deposit() payable']);

function fakeClient({ whsk = 0n, usdt = 0n, allowW = 0n, allowU = 0n, hsk = E18, simulateError = null, policyReady = true, decision = null, targetBps = 3000, previewFails = false, turnover = 0n } = {}) {
  const calls = { simulate: [] };
  const client = {
    calls,
    async readContract({ address, functionName, args }) {
      const a = address.toLowerCase();
      if (functionName === 'state') {
        return [{ agent: policyReady ? deployment.executor : '0x0000000000000000000000000000000000000001', reporter: deployment.reporter, version: 2n, targetBps, crashBps: 500, orderCap: 5_000_000n, active: true }, { whsk: 0n, cash: 0n, turnover }, { hourChangeBps: 0 }, 0n];
      }
      if (functionName === 'decimals') return 18; // 테스트넷 USDT 는 18자리
      if (functionName === 'previewQuote') return { dexPrice: PRICE, hourChangeBps: 12 };
      if (functionName === 'previewDecision') {
        if (previewFails) throw new Error('rpc timeout');
        // 기본 = 스튜디오 v3 처럼: 말한 방향 그대로, 넣을 토큰이 모자라면 NoRoom(7)
        const enough = args[1] === 0 ? usdt >= args[2] : whsk >= args[2];
        return [decision ?? (enough ? args[1] : 7), 0n, 0n, { dexPrice: PRICE }];
      }
      if (functionName === 'previewSwap') return [0n, (args[1] * 99n) / 100n, { dexPrice: PRICE }];
      if (functionName === 'balanceOf') return a === deployment.whsk.toLowerCase() ? whsk : usdt;
      if (functionName === 'allowance') return a === deployment.whsk.toLowerCase() ? allowW : allowU;
      throw new Error(`모르는 읽기 ${functionName}`);
    },
    async getBalance() {
      return hsk;
    },
    async getBlock() {
      return { timestamp: BigInt(Math.floor(NOW / 1000)) };
    },
    async simulateContract(o) {
      calls.simulate.push(o.functionName);
      if (simulateError) throw Object.assign(new Error('revert'), { walk: (fn) => (fn({ data: { errorName: simulateError } }) ? { data: { errorName: simulateError } } : null) });
      return {};
    },
  };
  return client;
}
const card = (side, amount = '1') => ({ address: OWNER, action: 'order', side, amount, id: `0x${'ab'.repeat(32)}`, expiresAt: NOW + 60_000, version: '2' });

test('매도: WHSK 가 모자라면 먼저 HSK → WHSK 바꾸기(모자란 만큼만)', async () => {
  const hsk = createHskTestnet({ client: fakeClient({ whsk: 0n }), now: () => NOW });
  const r = await hsk.prepare(card('sell', '1'));
  assert.equal(r.step, 'wrap');
  assert.equal(r.transaction.to, deployment.whsk);
  assert.equal(decodeFunctionData({ abi: tokenAbi, data: r.transaction.data }).functionName, 'deposit');
  assert.equal(BigInt(r.transaction.value), SELL_1);
  assert.equal((SELL_1 * PRICE) / E18, 1_000_000n, '올림한 수량의 환산 금액은 요청과 같다(1회 한도를 넘기지 않는다)');
  assert.match(r.stepText, /WHSK로 바꾸기/);
});

test('사용 승인은 한 번: 누적 한도(20 USDT)에서 남은 만큼(WHSK 는 5% 더), 남은 게 주문보다 작으면 주문만큼', async () => {
  const hsk = createHskTestnet({ client: fakeClient({ whsk: E18, allowW: 0n }), now: () => NOW });
  const r = await hsk.prepare(card('sell', '1'));
  assert.equal(r.step, 'approve');
  assert.equal(r.transaction.to, deployment.whsk);
  assert.match(r.stepText, /누적 한도 20 USDT까지 한 번만/);
  const d = decodeFunctionData({ abi: tokenAbi, data: r.transaction.data });
  assert.equal(d.functionName, 'approve');
  assert.equal(d.args[0].toLowerCase(), deployment.executor.toLowerCase());
  assert.equal(d.args[1], (ceilDiv(20_000_000n * E18, PRICE) * 105n) / 100n);
  // 매수: USDT 18자리로 남은 한도(19.5 USDT 썼으면 0.5) — 이번 주문(2)보다 작으면 주문만큼
  const buy = createHskTestnet({ client: fakeClient({ usdt: 10n * E18, turnover: 19_500_000n }), now: () => NOW });
  const b = decodeFunctionData({ abi: tokenAbi, data: (await buy.prepare(card('buy', '2'))).transaction.data });
  assert.equal(b.args[1], 2n * E18);
  const fresh = createHskTestnet({ client: fakeClient({ usdt: 10n * E18, turnover: 1_000_000n }), now: () => NOW });
  assert.equal(decodeFunctionData({ abi: tokenAbi, data: (await fresh.prepare(card('buy', '2'))).transaction.data }).args[1], 19n * E18);
});

test('매도: 준비가 끝나면 swapOrder(최소 수령량 = 계약 미리보기) · 시뮬레이션 먼저', async () => {
  const client = fakeClient({ whsk: E18, allowW: E18 });
  const hsk = createHskTestnet({ client, now: () => NOW });
  const r = await hsk.prepare(card('sell', '1'));
  assert.equal(r.step, 'swap');
  assert.equal(r.transaction.to, deployment.executor);
  assert.ok(Number(r.transaction.gas) >= 300_000, '실행 계약 v3 의 MIN_GAS(30만) 이상');
  const d = decodeFunctionData({ abi: v2Abi, data: r.transaction.data });
  assert.equal(d.functionName, 'swapOrder');
  const amountIn = SELL_1;
  assert.deepEqual([d.args[0], d.args[2], d.args[3], d.args[4]], [2n, 1, amountIn, (amountIn * 99n) / 100n]);
  assert.deepEqual(client.calls.simulate, ['swapOrder']);
  assert.equal(r.swap.tokenIn, 'WHSK');
  assert.equal(r.swap.tokenOut, 'USDT');
});

test('매수: USDT 가 모자라면 막고(매도로 받기), 비중과 상관없이 말한 방향 그대로 간다', async () => {
  const noUsdt = createHskTestnet({ client: fakeClient({ usdt: 0n }), now: () => NOW });
  await assert.rejects(noUsdt.prepare(card('buy', '1')), (e) => e.status === 409 && e.code === 'need_usdt' && /매도 주문으로 USDT/.test(e.message));
  // WHSK 가 대부분인 지갑(목표 30%)도 매수가 바로 스왑으로 — 예전(v2)에는 '전략이 매도를 요구'로 막혔다
  const heavy = createHskTestnet({ client: fakeClient({ whsk: 10n * E18, usdt: 3n * E18, allowU: 20n * E18 }), now: () => NOW });
  const h = await heavy.prepare(card('buy', '1'));
  assert.deepEqual([h.step, h.held], ['swap', null]);
  // 매수는 USDT 금액 그대로(18자리)
  const ok = createHskTestnet({ client: fakeClient({ usdt: 10n * E18, allowU: 10n * E18 }), now: () => NOW });
  const r = await ok.prepare(card('buy', '2'));
  const d = decodeFunctionData({ abi: v2Abi, data: r.transaction.data });
  assert.deepEqual([d.args[2], d.args[3]], [0, 2n * E18]);
  // HSK 도 모자라면 바꾸기도 못 한다
  const poor = createHskTestnet({ client: fakeClient({ whsk: 0n, hsk: 1n }), now: () => NOW });
  await assert.rejects(poor.prepare(card('sell', '1')), (e) => e.code === 'need_hsk');
});

test('영수증: 스왑이면 넣은 양 → 받은 양 · 준비 거래(setup) · config 에 토큰 주소', async () => {
  const id = `0x${'ab'.repeat(32)}`;
  const swapLog = {
    address: deployment.executor,
    topics: encodeEventTopics({ abi: v2Abi, eventName: 'SwapExecuted', args: { owner: OWNER, orderId: id } }),
    data: encodeAbiParameters(
      [{ type: 'uint8' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint64' }],
      [1, deployment.whsk, deployment.usdt, 10n ** 16n, 540_500_000_000_000_000n, 530_000_000_000_000_000n, PRICE],
    ),
  };
  const recLog = {
    address: deployment.executor,
    topics: encodeEventTopics({ abi: v2Abi, eventName: 'OrderRecorded', args: { owner: OWNER, orderId: id, version: 2n } }),
    data: encodeAbiParameters([{ type: 'uint8' }, { type: 'uint8' }, { type: 'uint64' }, { type: 'uint64' }], [1, 1, 542_113n, 542_113n]),
  };
  const input = encodeFunctionData({ abi: v2Abi, functionName: 'swapOrder', args: [2n, id, 1, 10n ** 16n, 0n, 1n] });
  const client = {
    ...fakeClient(),
    async getTransactionReceipt({ hash }) {
      if (hash.startsWith('0x5e')) return { from: OWNER, to: deployment.whsk, status: 'success', transactionHash: hash, logs: [] };
      return { from: OWNER, to: deployment.executor, status: 'success', transactionHash: hash, logs: [recLog, swapLog] };
    },
    async getTransaction() {
      return { input };
    },
  };
  const hsk = createHskTestnet({ client, now: () => NOW });
  const r = await hsk.receipt({ address: OWNER, hash: `0x${'cd'.repeat(32)}`, id, action: 'order' });
  assert.equal(r.status, 'confirmed');
  assert.equal(r.decision, 1);
  assert.deepEqual(r.swap, { side: 'sell', tokenIn: 'WHSK', tokenOut: 'USDT', amountIn: '0.01', amountOut: '0.5405' });
  assert.match(r.message, /테스트넷 HSKSwap 매도 완료 · 0\.01 WHSK → 0\.5405 USDT/);
  const s = await hsk.receipt({ address: OWNER, hash: `0x5e${'00'.repeat(31)}`, action: 'setup' });
  assert.equal(s.status, 'confirmed');
  const cfg = hsk.config();
  assert.equal(cfg.swap, true);
  assert.equal(cfg.whsk, deployment.whsk);
  assert.equal(cfg.executor, deployment.executor);
});

test('상태: 지갑 비중(WHSK 가치 ÷ 전체) — 스튜디오 v2 가 방향을 정하는 식과 같다', async () => {
  // WHSK 1개(54.211335 USDT) + USDT 54.211335 → 50%
  const hsk = createHskTestnet({ client: fakeClient({ whsk: E18, usdt: 54_211_335n * 10n ** 12n }), now: () => NOW });
  const st = await hsk.state(OWNER);
  assert.equal(st.weight, 50);
  assert.equal(st.ready, true);
  const empty = createHskTestnet({ client: fakeClient({}), now: () => NOW });
  assert.equal((await empty.state(OWNER)).weight, null);
});

test('막힐 주문(한도·급락·가격 검사)은 바꾸기·승인 없이 바로 보류 기록 거래', async () => {
  // 승인도 WHSK 도 없지만 1회 한도(5)를 넘는 6 USDT 매도: 체인에 '한도 초과로 차단'만 남긴다
  const capped = createHskTestnet({ client: fakeClient({ whsk: 0n, decision: 5 }), now: () => NOW });
  const r = await capped.prepare(card('sell', '6'));
  assert.equal(r.step, 'swap');
  assert.deepEqual(r.held, { decision: 5, text: '1회 한도 초과로 차단' });
  assert.equal(r.transaction.to, deployment.executor);
  const crash = createHskTestnet({ client: fakeClient({ usdt: 0n, decision: 3 }), now: () => NOW });
  assert.equal((await crash.prepare(card('buy', '1'))).held.decision, 3);
  // 넣을 토큰은 있는데 NoRoom(7)이면 보류 기록(문구는 잔고·한도)
  const room = createHskTestnet({ client: fakeClient({ whsk: E18, allowW: E18, decision: 7 }), now: () => NOW });
  assert.deepEqual((await room.prepare(card('sell', '1'))).held, { decision: 7, text: '지갑 잔고나 남은 한도보다 큰 주문이라 보류' });
});

test('새 지갑(파우셋 HSK 만): 매도면 모자란 만큼만 WHSK 로 바꾸고, 매수면 USDT 가 필요하다고 알린다', async () => {
  const fresh = createHskTestnet({ client: fakeClient({}), now: () => NOW });
  const r = await fresh.prepare(card('sell', '1'));
  assert.equal(r.step, 'wrap');
  assert.equal(BigInt(r.transaction.value), SELL_1, '목표 비중과 상관없이 이번 주문 양만');
  await assert.rejects(fresh.prepare(card('buy', '1')), (e) => e.status === 409 && e.code === 'need_usdt');
  // HSK 가 바꿀 양 + 가스(0.002)에 못 미치면 파우셋 안내
  const poor = createHskTestnet({ client: fakeClient({ hsk: SELL_1 + 1_000_000_000_000_000n }), now: () => NOW });
  await assert.rejects(poor.prepare(card('sell', '1')), (e) => e.status === 409 && e.code === 'need_hsk' && /파우셋/.test(e.message));
});

test('미리보기를 못 읽으면 멈춘다(바꾸기·승인 서명을 받지 않는다) · 끝나기 직전 카드는 받지 않는다 · 0.01 USDT 매도', async () => {
  const down = createHskTestnet({ client: fakeClient({ whsk: 0n, previewFails: true }), now: () => NOW });
  await assert.rejects(down.prepare(card('sell', '1')), (e) => e.status === 503 && /전략 판단을 읽지 못했어요/.test(e.message));
  const ok = createHskTestnet({ client: fakeClient({ whsk: E18, allowW: E18 }), now: () => NOW });
  await assert.rejects(ok.prepare({ ...card('sell', '1'), expiresAt: NOW + 9_000 }), (e) => e.status === 409 && e.code === 'expired');
  assert.equal((await ok.prepare({ ...card('sell', '1'), expiresAt: NOW + 300_000 })).step, 'swap'); // 카드 수명 5분
  await assert.rejects(ok.prepare({ ...card('sell', '1'), expiresAt: NOW + 306_000 }), (e) => e.code === 'expired');
  // 0.01 USDT: 내림이면 9,999 마이크로가 돼 계약 최소(0.01)에 걸렸다
  const tiny = await ok.prepare(card('sell', '0.01'));
  const amountIn = decodeFunctionData({ abi: v2Abi, data: tiny.transaction.data }).args[3];
  assert.equal((amountIn * PRICE) / E18, 10_000n);
});
