// HSKSwap live market and spread detection (lib/hsk-market.js). The voice-tool test lives in the full lounge app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceFromSqrt, priceFromTick, impactTable, arbSignal, venueArb, createHskMarket, marketBrief, HSK_MAINNET } from '../lib/hsk-market.js';

const Q96 = 2 ** 96;
// USDT per WHSK → sqrtPriceX96(BigInt)
const sqrtOf = (price, whskIs0) => {
  const raw = whskIs0 ? price / 1e12 : 1e12 / price;
  return BigInt(Math.round(Math.sqrt(raw) * Q96));
};
const close = (a, b, rel = 1e-9) => assert.ok(Math.abs(a / b - 1) < rel, `${a} ≈ ${b}`);

test('가격 환산: sqrtPriceX96·틱 → USDT per WHSK, 토큰 순서 둘 다', () => {
  close(priceFromSqrt(sqrtOf(0.0794, true), true), 0.0794);
  close(priceFromSqrt(sqrtOf(0.0794, false), false), 0.0794);
  // 틱 = log1.0001(raw)
  const tick = Math.log(0.0794 / 1e12) / Math.log(1.0001);
  close(priceFromTick(tick, true), 0.0794, 1e-6);
  assert.equal(priceFromSqrt(0n, true), null);
});

test('미끄러짐 표: 크기가 클수록 크고, 작은 주문은 수수료(30bp) 근처', () => {
  const L = 1475813786831558685n; // 11-27 메인넷 실측 활성 유동성
  for (const whskIs0 of [true, false]) {
    const t = impactTable({ L, sqrtPriceX96: sqrtOf(0.0794, whskIs0), whskIs0, price: 0.0794 });
    assert.deepEqual(t.map((x) => x.usd), [100, 1000, 10000]);
    assert.ok(t[0].buyBps >= 30 && t[0].buyBps < 40, String(t[0].buyBps));
    assert.ok(t[0].buyBps < t[1].buyBps && t[1].buyBps < t[2].buyBps);
    assert.ok(t[0].sellBps < t[2].sellBps);
  }
  assert.deepEqual(impactTable({ L: 0n, sqrtPriceX96: 1n, whskIs0: true, price: 1 }), []);
});

test('차익 판단: 거래소 호가 기준(이체 제외) · 오라클 기준 · 못 읽음', () => {
  const impact = [{ usd: 100, buyBps: 32.5, sellBps: 32.4 }];
  const venues = [{ name: 'Gate', bid: 0.08022, ask: 0.08024 }, { name: 'KuCoin', bid: 0.0801, ask: 0.0803 }, { name: 'MEXC', error: 'HTTP 503' }];
  const a = venueArb({ price: 0.0794, impact, venues });
  assert.equal(a.state, 'open');
  assert.equal(a.dir, 'buy_dex');
  assert.equal(a.venue, 'Gate');
  assert.ok(a.edgeBps > 60 && a.edgeBps < 75, String(a.edgeBps));
  assert.equal(a.venues.length, 2); // 못 읽은 곳은 뺀다
  assert.match(a.text, /HSKSwap에서 사서 Gate에 팔면 \$100 기준 .*거래소 수수료 0\.1% 포함, 이체 비용·시간 제외/);
  // 거래소 시장가 수수료(0.1%)도 남는 폭에서 뺀다
  close(venueArb({ price: 0.0794, impact, venues, takerBps: 0 }).edgeBps - a.edgeBps, 10, 0.02);
  // HSKSwap 이 비싸면 반대 방향
  const b = venueArb({ price: 0.0830, impact, venues });
  assert.equal(b.dir, 'sell_dex');
  // 차이가 작으면 기회 없음
  assert.equal(venueArb({ price: 0.0801, impact, venues }).state, 'none');
  assert.equal(venueArb({ price: 0.0794, impact, venues: [] }).state, 'unknown');
  // 오라클 기준: 수수료 + 오라클 여유를 넘어야
  assert.equal(arbSignal({ spreadBps: -49.2, impact }).state, 'none');
  assert.equal(arbSignal({ spreadBps: -150, impact }).state, 'open');
  assert.equal(arbSignal({ spreadBps: null }).state, 'unknown');
});

// 가짜 체인·거래소
function fakeChain({ price = 0.0794, whskIs0 = true, observeFails = false, oracleAgeSec = 600, now }) {
  return {
    async readContract({ address, functionName }) {
      if (functionName === 'token0') return whskIs0 ? HSK_MAINNET.whsk : HSK_MAINNET.usdt;
      if (functionName === 'decimals') return 8;
      if (functionName === 'slot0') return [sqrtOf(price, whskIs0), 0, 0, 0, 0, 0, true];
      if (functionName === 'liquidity') return 1475813786831558685n;
      if (functionName === 'balanceOf') return address === HSK_MAINNET.whsk ? 5_000_000n * 10n ** 18n : 400_000n * 10n ** 6n;
      if (functionName === 'latestRoundData') return [1n, 7_981_211n, 0n, BigInt(Math.floor((now() - oracleAgeSec * 1000) / 1000)), 1n];
      if (functionName === 'observe') {
        if (observeFails) throw new Error('OLD');
        return [[0n, -2_000_000n * 3600n], []]; // 평균 틱 −2,000,000 은 쓰지 않는다(아래에서 값만 확인)
      }
      throw new Error(`모르는 읽기 ${functionName}`);
    },
  };
}
const fakeFetch = (bid = 0.08022) => async (url) => ({
  ok: true,
  json: async () => (url.includes('gateio') ? [{ highest_bid: String(bid), lowest_ask: '0.08024', last: '0.08022' }] : url.includes('kucoin') ? { data: { bestBid: '0.0801', bestAsk: '0.0803', price: '0.0801' } } : { bidPrice: '0.0800', askPrice: '0.0804' }),
});

test('createHskMarket: 체인·거래소를 읽어 스냅숏 · 오라클 오래됨 표시 · 기록 · 못 읽으면 503', async () => {
  let t = Date.UTC(2026, 10, 27, 7, 0, 0);
  const now = () => t;
  const m = createHskMarket({ client: fakeChain({ now, oracleAgeSec: 5 * 3600 }), now, fetchImpl: fakeFetch() });
  const s = await m.view();
  close(s.dex.price, 0.0794, 1e-9);
  assert.equal(s.dex.feeBps, 30);
  assert.equal(Math.round(s.dex.whsk), 5_000_000);
  assert.ok(s.twap1h && s.twap1h.source === 'pool');
  assert.equal(s.oracle.stale, true);
  assert.equal(s.arb.state, 'open');
  assert.equal(s.cex.length, 3);
  assert.equal(s.history.length, 1);
  // 20초 안에는 다시 읽지 않는다
  const again = await m.view();
  assert.equal(again.at, s.at);
  // 브리핑 글
  const b = marketBrief(s);
  assert.match(b.hskswapPrice, /^0\.0794 USDT$/);
  assert.match(b.oraclePrice, /오래돼서 참고만/);
  assert.match(b.arbitrage, /Gate/);
  // observe 가 안 되면 서버 기록(55~70분 전)으로
  const m2 = createHskMarket({ client: fakeChain({ now, observeFails: true }), now, fetchImpl: fakeFetch() });
  assert.equal((await m2.view()).twap1h, null);
  t += 60 * 60e3;
  const s2 = await m2.view();
  assert.equal(s2.twap1h.source, 'server');
  // 처음부터 못 읽으면 503
  const bad = createHskMarket({ client: { readContract: async () => { throw new Error('rpc down'); } }, now, fetchImpl: null, log: { warn() {} } });
  await assert.rejects(bad.view(), (e) => e.status === 503 && /HSKSwap 시세를 못 읽었어요/.test(e.message));
});
