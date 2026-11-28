// HSK 테스트넷 에이전트 지갑(2026-11-28 사용자 "테스트넷 부분에서 내가 클릭 안 해도 너가 다 가능하게").
// MetaMask 는 사람이 누르지 않으면 서명하지 않으므로, 라운지 서버가 테스트넷 전용 키를 하나 갖고 주문의 모든 단계
// (HSK → WHSK 바꾸기 · 토큰 사용 승인 · 매수 자금 만들기 매도 · 스왑)를 직접 서명해 보낸다. 단계는 lib/hsk-testnet.js prepare 가
// 사람 지갑에 주는 것과 똑같다 — 한도(1회 5 · 누적 20 USDT)·급락 규칙·가격 검사는 계약이 그대로 막는다.
//
// 지키는 것
// - 테스트넷(체인 133)에서만: 보내기 전에 RPC 의 체인 번호를 확인하고, 다른 체인이면 아무것도 보내지 않는다. 메인넷 경로 없음
// - 키는 data/hsk-agent.key(0600)에만. 로그·응답·오류 문구 어디에도 싣지 않는다. 주소만 밖으로 나간다
// - 켜기/끄기(mode)는 사용자가 지갑 칸에서 직접(꺼져 있으면 주문을 받지 않는다). 주문은 한 번에 하나
// - 보내는 곳은 정해진 계약(WHSK · USDT · 전략 · 실행)뿐: prepare 가 다른 주소를 주면 멈춘다
import fs from 'node:fs';
import path from 'node:path';
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import deployment from './hsk-testnet-deployment.json' with { type: 'json' };

export const AGENT_CHAIN_ID = 133;
const RPC = 'https://testnet.hskchain.net';
const chain = defineChain({
  id: AGENT_CHAIN_ID, name: 'HashKey Chain Testnet', nativeCurrency: { name: 'Test HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const ALLOWED = new Set([deployment.whsk, deployment.usdt, deployment.studio, deployment.executor].map((a) => a.toLowerCase()));
const DEFAULT_TARGET = 30; // 참고 목표 비중(방향은 말한 대로라 판단에는 안 쓴다)
// 11-28 "심사 때 30~40초 대기": 테스트넷 블록은 2초인데 viem 기본은 영수증을 4초마다 본다 → 0.5초. 준비 거래 뒤 쉬기 1.5초 → 0.3초
export const RECEIPT_POLL_MS = 500;
export const SETTLE_MS = 300;
const tokenAbi = parseAbi(['function approve(address, uint256) returns (bool)', 'function deposit() payable', 'function allowance(address, address) view returns (uint256)']);
const TOTAL_CAP_MICRO = 20_000_000n;
// 워밍업(시연 전에 한 번): 전략 승인 · 사용 승인 둘 · WHSK 와 USDT 를 조금씩 미리 — 무대에서는 주문마다 스왑 거래 하나만
export const WARM = Object.freeze({ usdt: 1.5, sellUsdt: 2, whskUsdt: 2.5, gasKeep: 0.015 });
const reject = (message, status = 400, code = null) => { throw Object.assign(new Error(message), { status, code, expose: true }); };
export const AGENT_RATE = Object.freeze({ max: 12, windowMs: 10 * 60_000 }); // 주문은 10분에 12번까지(막힌 주문도 가스와 주문 번호를 쓴다)

/** data/hsk-agent.key 를 읽거나 처음이면 만든다(0600). 돌려주는 건 계정 객체뿐 */
export function loadAgentAccount(file, { create = true, fsImpl = fs } = {}) {
  let key = null;
  try { key = fsImpl.readFileSync(file, 'utf8').trim(); } catch { /* 처음 */ }
  if (!key) {
    if (!create) return null;
    key = generatePrivateKey();
    fsImpl.mkdirSync(path.dirname(file), { recursive: true });
    fsImpl.writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) reject('에이전트 지갑 키 파일 모양이 이상해요.', 500);
  return privateKeyToAccount(key);
}

/**
 * hsk: createHskTestnet() (state · prepare · receipt). account: viem 계정(테스트에서는 가짜).
 * stateFile: 켜기/끄기 상태(JSON). now: 시계. sleep: 기다리기(테스트에서 0).
 */
export function createHskAgent({ hsk, account, stateFile = null, publicClient = null, walletClient = null, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = console } = {}) {
  if (!hsk || !account) throw new Error('createHskAgent: hsk 와 account 가 필요해요');
  const pub = publicClient || createPublicClient({ chain, pollingInterval: RECEIPT_POLL_MS, transport: http(RPC, { timeout: 15_000, retryCount: 1 }) });
  const wallet = walletClient || createWalletClient({ account, chain, transport: http(RPC, { timeout: 15_000, retryCount: 1 }) });
  const address = account.address.toLowerCase();
  let on = false;
  try { on = JSON.parse(fs.readFileSync(stateFile, 'utf8')).on === true; } catch { /* 기본 꺼짐 */ }
  let running = null; // 지금 돌고 있는 주문(한 번에 하나)
  let chainOk = false;
  let fees = null; // { maxFeePerGas, maxPriorityFeePerGas, at }
  let policyVersion = null; // 승인된 전략 버전(한 번 확인하면 기억 — 실패하면 지운다)
  async function feeNow() {
    if (fees && now() - fees.at < 60_000) return fees;
    try {
      const f = await pub.estimateFeesPerGas();
      fees = { maxFeePerGas: f.maxFeePerGas * 2n, maxPriorityFeePerGas: f.maxPriorityFeePerGas, at: now() };
    } catch { fees = null; }
    return fees;
  }

  const readOn = () => {
    if (stateFile) { try { on = JSON.parse(fs.readFileSync(stateFile, 'utf8')).on === true; } catch { /* 파일이 없으면 지금 값 그대로 */ } }
    return on;
  };
  const recent = []; // 최근 주문 시각(너무 잦은 주문 막기)

  function setMode(value) {
    on = value === true;
    if (stateFile) {
      try { fs.writeFileSync(stateFile, JSON.stringify({ on, at: now() })); } catch (e) { log.warn?.('[hsk-agent] 상태 저장 실패', e.message); }
    }
    return on;
  }

  async function status() {
    const st = await hsk.state(address);
    return { on: readOn(), address, busy: !!running, ...st };
  }

  // 한 거래 보내기: 체인 번호 · 받는 주소 · 보내는 사람을 확인한 뒤 서명, 영수증까지 기다린다
  async function sendStep(tx, onSent = () => {}) {
    if (!tx || !ALLOWED.has(String(tx.to).toLowerCase())) reject('에이전트가 보낼 수 없는 주소라 멈췄어요.', 500);
    if (String(tx.from).toLowerCase() !== address) reject('에이전트 지갑이 아닌 주소의 거래라 멈췄어요.', 500);
    if (!chainOk) {
      if ((await pub.getChainId()) !== AGENT_CHAIN_ID) reject('HSK 테스트넷이 아니라 보내지 않았어요.', 503);
      chainOk = true;
    }
    const fee = await feeNow();
    const hash = await wallet.sendTransaction({
      account, chain, to: tx.to, data: tx.data, value: BigInt(tx.value || '0x0'), ...(tx.gas ? { gas: BigInt(tx.gas) } : {}),
      ...(fee ? { maxFeePerGas: fee.maxFeePerGas, maxPriorityFeePerGas: fee.maxPriorityFeePerGas } : {}),
    });
    try { onSent(hash); } catch { /* 알림은 없어도 된다 */ }
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: RECEIPT_POLL_MS });
    return { hash, status: r.status };
  }

  async function ensurePolicy(onStep) {
    if (policyVersion) return { ready: true, version: policyVersion };
    const st = await hsk.state(address);
    if (Number(st.gas) <= 0) reject(`에이전트 지갑에 테스트 HSK가 없어요. ${address} 로 받아 주세요.`, 409, 'need_gas');
    if (st.ready) { policyVersion = st.version; return st; }
    const p = await hsk.prepare({ address, action: 'policy', target: DEFAULT_TARGET });
    onStep({ step: 'policy', text: '전략 승인(1회 5 · 누적 20 USDT · 급락 땐 매수 보류)' });
    const sent = await sendStep(p.transaction);
    if (sent.status !== 'success') reject('전략 승인이 체인에서 실패했어요.', 502);
    onStep({ step: 'policy', text: '전략 승인 완료', hash: sent.hash, done: true });
    const after = await hsk.state(address);
    if (after.ready) policyVersion = after.version;
    return after;
  }

  /**
   * 주문 카드 하나를 끝까지: { side, amount, id, expiresAt } → { status, message, hash, link, decision, amount, swap, steps }
   * onStep({ step, text, hash?, done? }): 단계마다 화면·캐릭터에 알린다
   */
  async function run(card, { onStep = () => {}, shouldStop = () => false } = {}) {
    if (!readOn()) reject('에이전트 자동 실행이 꺼져 있어요. 지갑 칸에서 켜 주세요.', 409, 'agent_off');
    if (running) reject('에이전트가 앞 주문을 처리하는 중이에요. 끝나면 다시 말해 주세요.', 409, 'agent_busy');
    while (recent.length && now() - recent[0] > AGENT_RATE.windowMs) recent.shift();
    if (recent.length >= AGENT_RATE.max) reject('에이전트 주문이 너무 잦아요. 몇 분 뒤에 다시 말해 주세요.', 429, 'agent_rate');
    recent.push(now());
    // 멈춤 스위치(자동 실행 끄기 · 비상 정지)는 거래를 보내기 직전마다 다시 본다 — 이미 보낸 거래는 되돌릴 수 없다
    const checkStop = () => {
      if (!readOn()) reject('에이전트 자동 실행이 꺼져서 여기서 멈췄어요.', 409, 'agent_off');
      if (shouldStop()) reject('비상 정지 중이라 여기서 멈췄어요.', 409, 'stopped');
    };
    const steps = [];
    const note = (s) => { steps.push(s); try { onStep(s); } catch { /* 알림은 없어도 주문은 간다 */ } };
    running = (async () => {
      const st = await ensurePolicy(note);
      const order = { address, action: 'order', side: card.side, amount: String(card.amount), id: card.id, expiresAt: card.expiresAt, version: String(st.version) };
      let lastStep = null;
      for (let i = 0; i < 7; i++) {
        let p = await hsk.prepare(order);
        // 방금 끝낸 준비 단계가 또 오면 체인 읽기가 한 박자 늦은 것 — 같은 거래를 다시 서명하지 않고 잠깐 기다려 본다
        for (let w = 0; w < 6 && lastStep && p.step === lastStep; w++) {
          await sleep(700);
          p = await hsk.prepare(order);
        }
        checkStop();
        if (p.step && p.step !== 'swap') {
          lastStep = p.step;
          note({ step: p.step, text: p.stepText });
          const sent = await sendStep(p.transaction, (hash) => note({ step: p.step, text: p.stepText, hash, sent: true }));
          if (sent.status !== 'success') reject(`${p.stepText} 거래가 체인에서 실패했어요.`, 502);
          // 서버의 잔고 읽기가 한 박자 늦을 수 있다
          await sleep(SETTLE_MS);
          note({ step: p.step, text: p.stepText, hash: sent.hash, done: true });
          continue;
        }
        note({ step: 'swap', text: p.held ? `계약이 '${p.held.text}'로 보류할 주문이라 기록만 남겨요` : 'HSKSwap 스왑' });
        const sent = await sendStep(p.transaction, (hash) => note({ step: 'swap', text: '보냈어요 · 블록 확인 중', hash, sent: true }));
        const res = await hsk.receipt({ address, hash: sent.hash, id: card.id, action: 'order' });
        note({ step: 'swap', text: res.message, hash: sent.hash, done: true });
        return { ...res, steps, held: p.held || null };
      }
      reject('준비 단계가 끝나지 않았어요. 다시 말해 주세요.', 502);
    })();
    try {
      return await running;
    } catch (e) {
      policyVersion = null;
      fees = null;
      throw e;
    } finally {
      running = null;
    }
  }

  /**
   * 시연 전에 한 번: 전략 승인 → WHSK·USDT 사용 승인(누적 한도 남은 만큼) → HSK 를 WHSK 로 조금 → USDT 가 모자라면 작은 매도로 만들어 둔다.
   * 이미 된 것은 건너뛴다. 매도는 계약을 거치는 실제 주문이라 누적 한도에 든다(기본 2 USDT).
   */
  async function warmup({ onStep = () => {} } = {}) {
    if (!readOn()) reject('에이전트 자동 실행이 꺼져 있어요. 지갑 칸에서 켜 주세요.', 409, 'agent_off');
    if (running) reject('에이전트가 앞 일을 처리하는 중이에요.', 409, 'agent_busy');
    const steps = [];
    const note = (x) => { steps.push(x); try { onStep(x); } catch { /* 위와 같다 */ } };
    running = (async () => {
      await ensurePolicy(note);
      let st = await hsk.state(address);
      const price = Number(st.price); // USDT per WHSK(테스트넷 풀)
      if (!(price > 0)) reject('테스트넷 풀 가격을 못 읽었어요.', 503);
      const left = TOTAL_CAP_MICRO - BigInt(Math.round(Number(st.turnover || 0) * 1e6));
      // 사용 승인 둘(누적 한도에서 남은 만큼, WHSK 는 가격 움직임 5% 더) — 실행 계약은 내 지갑 주문의 그 양만 가져간다
      const usdtDec = 18; // 테스트넷 USDT
      const wantU = left * 10n ** BigInt(usdtDec - 6);
      const wantW = BigInt(Math.ceil((Number(left) / 1e6 / price) * 1.05 * 1e18));
      for (const [token, want, name] of [[deployment.whsk, wantW, 'WHSK'], [deployment.usdt, wantU, 'USDT']]) {
        const allowed = await pub.readContract({ address: token, abi: tokenAbi, functionName: 'allowance', args: [address, deployment.executor] });
        if (allowed >= want / 2n) continue;
        const text = `${name} 사용 승인(누적 한도 20 USDT까지 한 번만)`;
        note({ step: 'approve', text });
        const sent = await sendStep({ from: address, to: token, data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [deployment.executor, want] }), value: '0x0' }, (hash) => note({ step: 'approve', text, hash, sent: true }));
        if (sent.status !== 'success') reject(`${text} 거래가 실패했어요.`, 502);
        note({ step: 'approve', text, hash: sent.hash, done: true });
      }
      // HSK → WHSK: WHSK 가 WARM.whskUsdt 어치보다 적으면, 가스 몫을 남기고 그만큼 바꾼다
      st = await hsk.state(address);
      const whskValue = Number(st.whsk || 0) * price;
      const gas = Number(st.gas || 0);
      if (whskValue < WARM.whskUsdt + (Number(st.usdt || 0) < WARM.usdt ? WARM.sellUsdt : 0)) {
        const needW = (WARM.whskUsdt + (Number(st.usdt || 0) < WARM.usdt ? WARM.sellUsdt : 0) - whskValue) / price;
        const wrap = Math.min(needW * 1.03, gas - WARM.gasKeep);
        if (wrap > 0.0001) {
          const wei = BigInt(Math.floor(wrap * 1e18));
          const text = `HSK ${wrap.toFixed(6)}개를 WHSK로 바꾸기`;
          note({ step: 'wrap', text });
          const sent = await sendStep({ from: address, to: deployment.whsk, data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }), value: `0x${wei.toString(16)}` }, (hash) => note({ step: 'wrap', text, hash, sent: true }));
          if (sent.status !== 'success') reject('HSK 바꾸기가 실패했어요.', 502);
          note({ step: 'wrap', text, hash: sent.hash, done: true });
          await sleep(SETTLE_MS);
        }
      }
      // USDT 가 모자라면 작은 매도로 만들어 둔다(무대에서 매수가 바로 되게)
      st = await hsk.state(address);
      if (Number(st.usdt || 0) < WARM.usdt && Number(st.whsk || 0) * price >= WARM.sellUsdt) {
        const id = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
        const order = { address, action: 'order', side: 'sell', amount: String(WARM.sellUsdt), id, expiresAt: now() + 300_000, version: String(st.version) };
        const p = await hsk.prepare(order);
        if (p.step === 'swap' && !p.held) {
          const text = `USDT 미리 만들기: ${WARM.sellUsdt} USDT 어치 매도`;
          note({ step: 'fund', text });
          const sent = await sendStep(p.transaction, (hash) => note({ step: 'fund', text, hash, sent: true }));
          const res = await hsk.receipt({ address, hash: sent.hash, id, action: 'order' });
          note({ step: 'fund', text: res.message, hash: sent.hash, done: true });
        }
      }
      const end = await hsk.state(address);
      // 준비가 다 됐는지(무대에서 매수·매도가 거래 1번으로 되는지) 같이 알려 준다 — HSK 가 모자라면 일부만 된다
      return { ok: true, steps, whsk: end.whsk, usdt: end.usdt, gas: end.gas, turnover: end.turnover,
        buyReady: Number(end.usdt || 0) >= 1, sellReady: Number(end.whsk || 0) * price >= 1 };
    })();
    try { return await running; } finally { running = null; }
  }

  return { address, isOn: readOn, setMode, status, run, warmup, busy: () => !!running };
}
