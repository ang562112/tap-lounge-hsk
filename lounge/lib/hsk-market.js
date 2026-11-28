// HSKSwap 실시세·스프레드(2026-11-27, HSK 해커톤 트랙 1 "시장 감시·온체인 데이터·차익·스프레드" + 공식 제품 가산점).
// 읽기만 한다(주문·서명 없음). HSK Chain 메인넷에서:
//   - HSKSwap(Uniswap V3 방식) WHSK/USDT 0.3% 풀: slot0(현재가) · liquidity · 풀 잔고 · observe(1시간 TWAP)
//   - APRO 공식 오라클 HSK/USD(latestRoundData) — HSK Chain 문서 Tools › Oracle 에 실린 피드
//   - 중앙 거래소 HSK/USDT 호가(Gate · KuCoin · MEXC 공개 API, 키 없음) — 실제로 사고팔 수 있는 가격
// 차익 기회 = HSKSwap 에서 사고(수수료·미끄러짐 포함) 거래소 매수호가에 팔거나, 그 반대가 남는 경우. 탐지만 한다(실행·이체 없음).
// APRO 는 갱신이 드물어(0.5% 움직일 때만, 11-27 실측 4.7시간 전 값) 판단에 쓰지 않고 참고·오래됨 표시만 한다.
import { createPublicClient, defineChain, http, parseAbi } from 'viem';

export const HSK_MAINNET = Object.freeze({
  chainId: 177,
  rpc: 'https://mainnet.hsk.xyz',
  explorer: 'https://hsk.blockscout.com',
  factory: '0x972cA9D1662F5e029cD18327D29026532E84c742', // HSKSwap V3 팩토리(app.hskswap.com 설정과 체인에서 확인)
  pool: '0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC', // WHSK/USDT 0.3%
  fee: 3000,
  whsk: '0xB210D2120d57b758EE163cFfb43e73728c471Cf1', // HSK Chain 공식 토큰 계약
  usdt: '0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029', // 6자리
  oracle: '0x86CE42c1b714149Dc3A7b17169EF67b5F78A224b', // APRO HSK/USD
});
const FEE_BPS = HSK_MAINNET.fee / 100; // 30bp
export const MIN_EDGE_BPS = 20; // 수수료·미끄러짐을 빼고 이만큼은 남아야 기회로 본다
export const CEX_TAKER_BPS = 10; // 거래소 시장가 수수료 가정(Gate·KuCoin 기본 0.1%, MEXC 는 더 낮다) — 남는 폭에서 뺀다
export const ORACLE_SLACK_BPS = 50; // APRO 피드는 0.5% 움직여야 갱신된다 — 그 안의 차이는 오라클이 늦은 것일 수 있다
export const IMPACT_SIZES = Object.freeze([100, 1000, 10000]); // 달러
export const ORACLE_STALE_SEC = 2 * 3600; // 이보다 오래된 오라클 값은 '오래됨'으로 표시
export const CEX_VENUES = Object.freeze([
  Object.freeze({ id: 'gate', name: 'Gate', url: 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=HSK_USDT', parse: (j) => ({ bid: +j?.[0]?.highest_bid, ask: +j?.[0]?.lowest_ask, last: +j?.[0]?.last }) }),
  Object.freeze({ id: 'kucoin', name: 'KuCoin', url: 'https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=HSK-USDT', parse: (j) => ({ bid: +j?.data?.bestBid, ask: +j?.data?.bestAsk, last: +j?.data?.price }) }),
  Object.freeze({ id: 'mexc', name: 'MEXC', url: 'https://api.mexc.com/api/v3/ticker/bookTicker?symbol=HSKUSDT', parse: (j) => ({ bid: +j?.bidPrice, ask: +j?.askPrice, last: null }) }),
]);
const HISTORY_MS = 2 * 3600e3;

const fin = Number.isFinite;
const Q96 = 2 ** 96;

// ---------- 계산만(시험: test/hsk-market.test.js) ----------
// sqrtPriceX96(raw 단위) → USDT per WHSK. whskIs0 = 풀의 token0 이 WHSK 인가
export function priceFromSqrt(sqrtPriceX96, whskIs0, decW = 18, decQ = 6) {
  const s = Number(sqrtPriceX96) / Q96;
  const raw = s * s; // token1 raw / token0 raw
  if (!fin(raw) || raw <= 0) return null;
  return whskIs0 ? raw * 10 ** (decW - decQ) : (1 / raw) * 10 ** (decW - decQ);
}
export function priceFromTick(tick, whskIs0, decW = 18, decQ = 6) {
  const raw = 1.0001 ** tick;
  return whskIs0 ? raw * 10 ** (decW - decQ) : (1 / raw) * 10 ** (decW - decQ);
}
export const bpsOf = (a, b) => (fin(a) && fin(b) && b > 0 ? (a / b - 1) * 1e4 : null);

// 한 가격 구간 안에서의 V3 교환(수수료 뺀 입력). 현재 틱 구간을 넘으면 근사치다(큰 주문은 실제로 더 미끄러진다)
// amountIn·결과는 raw 단위, L = 활성 유동성, sqrtP = sqrtPriceX96 / 2^96
export function swapOut(amountIn, inIsToken0, L, sqrtP, feePpm = 3000) {
  const a = amountIn * (1 - feePpm / 1e6);
  if (!(a > 0) || !(L > 0) || !(sqrtP > 0)) return 0;
  if (inIsToken0) {
    const q = (L * sqrtP) / (L + a * sqrtP);
    return L * (sqrtP - q);
  }
  const q = sqrtP + a / L;
  return L * (1 / sqrtP - 1 / q);
}

// 달러 크기별 체결 손해(bp, 수수료 포함): 살 때(USDT → WHSK)와 팔 때(WHSK → USDT)
export function impactTable({ L, sqrtPriceX96, whskIs0, price, sizes = IMPACT_SIZES, decW = 18, decQ = 6, feePpm = 3000 }) {
  const sp = Number(sqrtPriceX96) / Q96;
  const Ln = Number(L);
  if (!(sp > 0) || !(Ln > 0) || !(price > 0)) return [];
  return sizes.map((usd) => {
    // 사기: USDT 넣기
    const usdtIn = usd * 10 ** decQ;
    const whskOut = swapOut(usdtIn, !whskIs0, Ln, sp, feePpm) / 10 ** decW;
    const buyPx = whskOut > 0 ? usd / whskOut : null;
    // 팔기: 그 달러어치 WHSK 넣기
    const whskIn = (usd / price) * 10 ** decW;
    const usdtOut = swapOut(whskIn, whskIs0, Ln, sp, feePpm) / 10 ** decQ;
    const sellPx = usdtOut > 0 ? usdtOut / (usd / price) : null;
    return { usd, buyBps: buyPx ? Math.round(bpsOf(buyPx, price) * 10) / 10 : null, sellBps: sellPx ? Math.round(-bpsOf(sellPx, price) * 10) / 10 : null };
  });
}

// 스프레드 → 기회 판단. spreadBps = (HSKSwap / 오라클 − 1)
//   HSKSwap 이 싸면 'buy_dex'(HSKSwap 에서 사는 쪽), 비싸면 'sell_dex'. 남는 폭 = |스프레드| − 수수료 − 그 크기의 미끄러짐 − 오라클 늦음 여유
export function arbSignal({ spreadBps, impact = [], feeBps = FEE_BPS, slackBps = ORACLE_SLACK_BPS, minEdgeBps = MIN_EDGE_BPS }) {
  if (!fin(spreadBps)) return { state: 'unknown', text: '두 가격 중 하나를 못 읽었어요' };
  const dir = spreadBps < 0 ? 'buy_dex' : 'sell_dex';
  const first = impact[0] || null;
  const slip = first ? (dir === 'buy_dex' ? first.buyBps : first.sellBps) || 0 : 0;
  const slipOnly = Math.max(0, slip - feeBps); // impact 표는 수수료를 포함한다
  const edgeBps = Math.round((Math.abs(spreadBps) - feeBps - slipOnly - slackBps) * 10) / 10;
  const open = edgeBps >= minEdgeBps;
  return {
    state: open ? 'open' : 'none',
    dir,
    edgeBps,
    sizeUsd: first?.usd ?? null,
    text: open
      ? `${dir === 'buy_dex' ? 'HSKSwap 가격이 오라클보다 싸요' : 'HSKSwap 가격이 오라클보다 비싸요'} · 수수료·미끄러짐·오라클 여유를 빼고 ${edgeBps}bp 남아요`
      : `차이 ${Math.round(Math.abs(spreadBps))}bp · 수수료 ${feeBps}bp와 오라클 여유 ${slackBps}bp를 빼면 남는 폭이 없어요`,
  };
}

// 거래소 호가 기준 차익: size 달러로 HSKSwap 에서 사서(수수료·미끄러짐 포함) 거래소 매수호가에 팔기(buy_dex),
// 또는 거래소 매도호가에 사서 HSKSwap 에 팔기(sell_dex). 거래소 수수료(takerBps)도 뺀다. 이체 비용·시간은 빠져 있다(표시 글에 적는다)
export function venueArb({ price, impact = [], venues = [], minEdgeBps = MIN_EDGE_BPS, takerBps = CEX_TAKER_BPS }) {
  const ok = venues.filter((v) => fin(v.bid) && fin(v.ask) && v.bid > 0 && v.ask > 0);
  const first = impact[0];
  if (!fin(price) || !first || !ok.length) return { state: 'unknown', text: '거래소 호가나 HSKSwap 값을 못 읽었어요', venues: [] };
  const buyPx = price * (1 + (first.buyBps || 0) / 1e4);
  const sellPx = price * (1 - (first.sellBps || 0) / 1e4);
  const rows = ok.map((v) => ({ venue: v.name, bid: v.bid, ask: v.ask, buyDexBps: Math.round((bpsOf(v.bid, buyPx) - takerBps) * 10) / 10, sellDexBps: Math.round((bpsOf(sellPx, v.ask) - takerBps) * 10) / 10 }));
  const best = rows.reduce((a, r) => {
    const cand = r.buyDexBps >= r.sellDexBps ? { dir: 'buy_dex', edgeBps: r.buyDexBps, venue: r.venue } : { dir: 'sell_dex', edgeBps: r.sellDexBps, venue: r.venue };
    return !a || cand.edgeBps > a.edgeBps ? cand : a;
  }, null);
  const open = best.edgeBps >= minEdgeBps;
  return {
    state: open ? 'open' : 'none',
    ...best,
    sizeUsd: first.usd,
    venues: rows,
    text: open
      ? `${best.dir === 'buy_dex' ? `HSKSwap에서 사서 ${best.venue}에 팔면` : `${best.venue}에서 사서 HSKSwap에 팔면`} $${first.usd} 기준 ${best.edgeBps}bp 남아요(HSKSwap 수수료·미끄러짐과 거래소 수수료 ${takerBps / 100}% 포함, 이체 비용·시간 제외)`
      : `가장 나은 곳(${best.venue})도 $${first.usd} 기준 ${best.edgeBps}bp라 남는 폭이 없어요`,
  };
}

// ---------- 체인 읽기 ----------
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
  'function token0() view returns (address)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
]);
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)']);
const feedAbi = parseAbi(['function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)', 'function decimals() view returns (uint8)']);

const mainnetChain = defineChain({
  id: HSK_MAINNET.chainId,
  name: 'HashKey Chain',
  nativeCurrency: { name: 'HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: [HSK_MAINNET.rpc] } },
  blockExplorers: { default: { name: 'Blockscout', url: HSK_MAINNET.explorer } },
});

export function createHskMarket({ client = null, cfg = HSK_MAINNET, now = Date.now, pollMs = 30_000, log = console, fetchImpl = globalThis.fetch, venues = CEX_VENUES } = {}) {
  const cex = () =>
    Promise.all(
      venues.map(async (v) => {
        try {
          const r = await fetchImpl(v.url, { signal: AbortSignal.timeout(5_000), headers: { accept: 'application/json' } });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          return { name: v.name, ...v.parse(await r.json()) };
        } catch (e) {
          return { name: v.name, error: e?.message || String(e) };
        }
      }),
    );
  const c = client || createPublicClient({ chain: mainnetChain, transport: http(cfg.rpc, { timeout: 8_000, retryCount: 1 }) });
  const S = { snap: null, history: [], whskIs0: null, oracleDec: null, timer: null, inflight: null, errors: 0 };
  const rc = (address, abi, functionName, args) => c.readContract({ address, abi, functionName, ...(args ? { args } : {}) });

  async function refresh() {
    if (S.inflight) return S.inflight;
    S.inflight = (async () => {
      const t = now();
      if (S.whskIs0 == null) S.whskIs0 = String(await rc(cfg.pool, poolAbi, 'token0')).toLowerCase() === cfg.whsk.toLowerCase();
      if (S.oracleDec == null) S.oracleDec = Number(await rc(cfg.oracle, feedAbi, 'decimals'));
      const [s0, L, balW, balQ, round, twap, cexRows] = await Promise.all([
        rc(cfg.pool, poolAbi, 'slot0'),
        rc(cfg.pool, poolAbi, 'liquidity'),
        rc(cfg.whsk, erc20Abi, 'balanceOf', [cfg.pool]),
        rc(cfg.usdt, erc20Abi, 'balanceOf', [cfg.pool]),
        rc(cfg.oracle, feedAbi, 'latestRoundData').catch(() => null),
        rc(cfg.pool, poolAbi, 'observe', [[3600, 0]]).catch(() => null),
        fetchImpl ? cex() : Promise.resolve([]),
      ]);
      const price = priceFromSqrt(s0[0], S.whskIs0);
      let twap1h = null;
      if (twap) {
        const avgTick = Number(twap[0][1] - twap[0][0]) / 3600;
        const p = priceFromTick(avgTick, S.whskIs0);
        twap1h = { price: p, changeBps: Math.round(bpsOf(price, p) * 10) / 10, source: 'pool' };
      } else {
        // 풀 기록이 짧으면(관측 칸이 모자람) 서버가 모은 지난 값으로
        const old = S.history.find((h) => t - h.t >= 55 * 60e3 && t - h.t <= 70 * 60e3);
        if (old) twap1h = { price: old.dex, changeBps: Math.round(bpsOf(price, old.dex) * 10) / 10, source: 'server' };
      }
      const oracle = round ? { price: Number(round[1]) / 10 ** S.oracleDec, updatedAt: Number(round[3]) * 1000 } : null;
      if (oracle) {
        oracle.ageSec = Math.round((t - oracle.updatedAt) / 1000);
        oracle.stale = oracle.ageSec > ORACLE_STALE_SEC;
      }
      const spreadBps = oracle ? Math.round(bpsOf(price, oracle.price) * 10) / 10 : null;
      const impact = impactTable({ L: L, sqrtPriceX96: s0[0], whskIs0: S.whskIs0, price });
      const snap = {
        at: t,
        chainId: cfg.chainId,
        source: 'HSKSwap · APRO',
        dex: { price, pool: cfg.pool, feeBps: cfg.fee / 100, tick: Number(s0[1]), liquidity: String(L), whsk: Number(balW) / 1e18, usdt: Number(balQ) / 1e6, tvlUsd: Number(balW) / 1e18 * price + Number(balQ) / 1e6 },
        twap1h,
        oracle,
        spreadBps,
        impact,
        oracleArb: arbSignal({ spreadBps, impact }), // 참고(오라클이 오래되면 판단에 안 씀)
        cex: cexRows,
        arb: venueArb({ price, impact, venues: cexRows }),
        links: { pool: `${cfg.explorer}/address/${cfg.pool}`, oracle: `${cfg.explorer}/address/${cfg.oracle}` },
      };
      S.snap = snap;
      S.errors = 0;
      S.history.push({ t, dex: price, oracle: oracle?.price ?? null, spreadBps, edgeBps: snap.arb.edgeBps ?? null });
      while (S.history.length && t - S.history[0].t > HISTORY_MS) S.history.shift();
      return snap;
    })()
      .catch((e) => {
        S.errors++;
        if (S.errors <= 3 || S.errors % 20 === 0) log.warn?.('[hsk-market]', e?.shortMessage || e?.message || e);
        throw e;
      })
      .finally(() => {
        S.inflight = null;
      });
    return S.inflight;
  }

  return {
    refresh,
    // 화면·음성: 오래된 값이면(기본 20초) 새로 읽는다. 못 읽으면 마지막 값 + error
    async view({ maxAgeMs = 20_000 } = {}) {
      if (!S.snap || now() - S.snap.at > maxAgeMs) {
        try {
          await refresh();
        } catch (e) {
          if (!S.snap) throw Object.assign(new Error(`HSKSwap 시세를 못 읽었어요: ${e?.shortMessage || e?.message || e}`), { status: 503 });
          return { ...S.snap, stale: true, error: e?.shortMessage || e?.message || String(e), history: S.history.slice(-120) };
        }
      }
      return { ...S.snap, history: S.history.slice(-120) };
    },
    last: () => S.snap,
    start() {
      if (S.timer) return;
      refresh().catch(() => {});
      S.timer = setInterval(() => refresh().catch(() => {}), pollMs);
      S.timer.unref?.();
    },
    stop() {
      clearInterval(S.timer);
      S.timer = null;
    },
  };
}

// 음성·대화용 짧은 글(숫자는 스냅숏에 있는 것만)
export function marketBrief(s) {
  if (!s) return null;
  const p = (x, d = 4) => (fin(x) ? x.toFixed(d) : '—');
  return {
    hskswapPrice: `${p(s.dex.price)} USDT`,
    oraclePrice: s.oracle ? `${p(s.oracle.price)} USD(APRO, ${Math.round((s.oracle.ageSec || 0) / 60)}분 전 갱신${s.oracle.stale ? ' · 오래돼서 참고만' : ''})` : '못 읽음',
    oracleSpread: fin(s.spreadBps) ? `${s.spreadBps > 0 ? '+' : ''}${s.spreadBps}bp` : '모름',
    exchanges: (s.cex || []).filter((v) => fin(v.bid)).map((v) => `${v.name} 매수호가 ${p(v.bid)} · 매도호가 ${p(v.ask)}`).join(' / ') || '못 읽음',
    hourChange: s.twap1h ? `${s.twap1h.changeBps > 0 ? '+' : ''}${s.twap1h.changeBps}bp(1시간 평균 대비)` : '모름',
    poolDepth: `WHSK ${Math.round(s.dex.whsk).toLocaleString('en-US')}개 · USDT ${Math.round(s.dex.usdt).toLocaleString('en-US')}`,
    slippage: s.impact.map((x) => `$${x.usd.toLocaleString('en-US')} 살 때 ${x.buyBps}bp · 팔 때 ${x.sellBps}bp`).join(' / '),
    arbitrage: s.arb.text,
    stale: !!s.stale,
  };
}
