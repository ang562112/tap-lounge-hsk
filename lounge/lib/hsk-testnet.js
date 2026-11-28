import {
  createPublicClient, decodeEventLog, decodeFunctionData, defineChain, encodeFunctionData,
  formatUnits, http, isAddress, keccak256, parseAbi, parseUnits, stringToHex, TransactionReceiptNotFoundError,
} from 'viem';
import deployment from './hsk-testnet-deployment.json' with { type: 'json' };
import v2Abi from './hsk-testnet-v2-abi.json' with { type: 'json' }; // 11-27 v2: HSKSwap 실시세 + 실제 스왑(artifacts/hsk-hackathon)

// 11-27 v2: 주문은 HSKSwap 풀 가격으로 판단하고, 통과하면 실행 계약이 HSKSwap 라우터로 실제 스왑한다(받은 토큰은 바로 내 지갑).
// 11-28 스튜디오 v3 + 실행 계약 v4: 사고팔 방향은 사용자가 말한 그대로(목표 비중은 참고로만 기록). 계약은 한도·급락·가격 검사·잔고를 본다.
// 스왑은 시작 가스가 30만 이상이어야 한다(MIN_GAS) — 지갑 추정이 모자라 실패한 적이 있어 거래에 가스를 넣어 보낸다
const { studio, executor, reporter, whsk, usdt } = deployment;
const chain = defineChain({
  id: 133, name: 'HashKey Chain Testnet',
  nativeCurrency: { name: 'Test HSK', symbol: 'HSK', decimals: 18 },
  rpcUrls: { default: { http: ['https://testnet.hskchain.net'] } },
  blockExplorers: { default: { name: 'HSK Testnet Explorer', url: 'https://testnet-explorer.hskchain.net' } },
});

const policyAbi = parseAbi([
  'struct Policy { address agent; address reporter; uint64 version; uint16 targetBps; uint16 crashBps; uint64 orderCap; bool active; }',
  'struct Portfolio { uint256 whsk; uint64 cash; uint64 turnover; }',
  'struct Quote { uint64 id; uint64 version; uint64 observedAt; uint64 price; int32 hourChangeBps; }',
  'function state(address owner) view returns (Policy policy, Portfolio portfolio, Quote quote, uint64 lastDecisionQuote)',
  'function approve(address agent, address reporter, uint16 targetBps, uint64 orderCap, uint16 crashBps) returns (uint64)',
  'event Approved(address indexed owner, uint64 indexed version, address agent, address reporter, uint16 targetBps, uint64 orderCap, uint16 crashBps)',
]);
// v2 ABI(빌드 결과 그대로) + 스튜디오가 되돌릴 때 쓰는 오류
const executorAbi = [...v2Abi, ...parseAbi(['error InvalidQuote()', 'error QuoteUnavailable()', 'error InvalidSide()'])];
const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function allowance(address, address) view returns (uint256)',
  'function decimals() view returns (uint8)', 'function approve(address, uint256) returns (bool)', 'function deposit() payable',
]);
const codes = ['매수 완료', '매도 완료', '보유 비중이 허용 범위 안이라 보류', '급락 기준에 닿아 매수 보류',
  '견적 만료로 보류', '1회 한도 초과로 차단', '누적 한도 초과로 차단', '지갑 잔고나 남은 한도보다 큰 주문이라 보류', '가격 검사에 걸려 보류']; // 7 = 스튜디오 v3 NoRoom(0.01 USDT 미만이거나 지갑에 넣을 토큰이 모자람)
const TOTAL_CAP_MICRO = 20_000_000; // 스튜디오의 누적 한도(20 USDT)
const GAS_RESERVE = 2_000_000_000_000_000n; // 0.002 HSK: 바꾸기 뒤에 승인·스왑 가스가 남아야 한다
const hashPattern = /^0x[0-9a-f]{64}$/i;
const same = (a, b) => typeof a === 'string' && a.toLowerCase() === b?.toLowerCase();
// code: 화면이 오류 종류를 글자 맞추기 없이 알게(캐릭터가 그 단계의 말을 고른다 — lib/voice/hsk-voice.js)
// expose: 우리가 쓴 안내문이라 화면에 그대로 보여도 되는 오류(viem 의 HTTP 오류도 status 가 있어서 status 만으로는 구분이 안 된다 — 11-28 검수)
const reject = (message, status = 400, code = null) => { throw Object.assign(new Error(message), { status, code, expose: true }); };
const account = (value) => typeof value === 'string' && isAddress(value, { strict: false })
  ? value.toLowerCase() : reject('유효한 지갑 주소가 필요해요.');

function eventIn(receipt, address, abi, name) {
  for (const log of receipt.logs) {
    if (!same(log.address, address)) continue;
    try {
      const event = decodeEventLog({ abi, ...log });
      if (event.eventName === name) return event.args;
    } catch { /* Other events from the same contract. */ }
  }
  return null;
}

export function createHskTestnet({ client = createPublicClient({ chain, transport: http(undefined, { timeout: 8_000, retryCount: 1 }) }), now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  function config() {
    return { studio, executor, whsk, usdt, swap: true, chainId: '0x85', chainName: chain.name, nativeCurrency: chain.nativeCurrency,
      rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: [chain.blockExplorers.default.url] };
  }

  const read = (owner) => client.readContract({ address: studio, abi: policyAbi, functionName: 'state', args: [owner] });
  const tok = (address, functionName, args) => client.readContract({ address, abi: tokenAbi, functionName, ...(args ? { args } : {}) });
  let usdtDec = null;
  const usdtDecimals = async () => (usdtDec ??= Number(await tok(usdt, 'decimals'))); // 테스트넷 USDT 는 18자리
  const live = () => client.readContract({ address: executor, abi: executorAbi, functionName: 'previewQuote' }); // { dexPrice: 마이크로 USDT per WHSK, ... }
  // 지갑의 WHSK 비중(%) — 스튜디오 v2 가 방향을 정할 때 쓰는 것과 같은 식(WHSK 가치 ÷ (WHSK 가치 + USDT)). 둘 다 0 이면 null
  const weightOf = (wB, uB, dec, q) => {
    if (wB == null || uB == null || dec == null || !q) return null;
    const wv = (Number(formatUnits(wB, 18)) * Number(q.dexPrice)) / 1e6;
    const total = wv + Number(formatUnits(uB, dec));
    return total > 0 ? Math.round((wv / total) * 1000) / 10 : null;
  };
  const ready = (p) => p.active && same(p.agent, executor) && same(p.reporter, reporter);

  async function state(address) {
    const owner = account(address);
    const [[p, portfolio, quote], balance, wB, uB, dec, q] = await Promise.all([read(owner), client.getBalance({ address: owner }),
      tok(whsk, 'balanceOf', [owner]).catch(() => null), tok(usdt, 'balanceOf', [owner]).catch(() => null), usdtDecimals().catch(() => null), live().catch(() => null)]);
    // hourChangeBps: 체인에 올라온 최근 견적의 1시간 변화(bp) — 캐릭터가 목표 비중을 추천할 때 근거로 말한다
    return { ready: ready(p), target: p.version ? p.targetBps / 100 : 30, version: String(p.version),
      cap: formatUnits(p.orderCap, 6), turnover: formatUnits(portfolio.turnover, 6), gas: formatUnits(balance, 18),
      hourChangeBps: Number(q?.hourChangeBps ?? quote?.hourChangeBps ?? 0),
      whsk: wB == null ? null : formatUnits(wB, 18), usdt: uB == null || dec == null ? null : formatUnits(uB, dec), price: q ? Number(q.dexPrice) / 1e6 : null,
      weight: weightOf(wB, uB, dec, q) };
  }

  async function prepare(body) {
    const from = account(body.address);
    if (body.action === 'policy') {
      const target = body.target;
      if (!Number.isInteger(target) || target < 5 || target > 95) reject('목표 WHSK 비중은 5~95%의 정수로 입력해 주세요.');
      const data = encodeFunctionData({ abi: policyAbi, functionName: 'approve', args: [executor, reporter, target * 100, 5_000_000n, 500] });
      return { transaction: { from, to: studio, data, value: '0x0' } };
    }

    const { side, expiresAt, id, amount, version } = body;
    if (body.action !== 'order' || !['buy', 'sell'].includes(side) || !hashPattern.test(id)
      || !/^\d{1,3}(?:\.\d{1,6})?$/.test(amount) || !Number.isSafeInteger(expiresAt)
      || typeof version !== 'string' || !/^\d{1,20}$/.test(version)) reject('주문 카드가 유효하지 않아요.');
    // 카드 수명 5분(lib/voice/runtime.js): 서명이 최대 3번(WHSK 바꾸기 → 사용 승인 → 스왑)이라 2분은 빠듯했다.
    // 끝나기 10초 전부터는 받지 않는다 — 서명하는 사이에 체인 마감(deadline)을 넘겨 되돌려지는 걸 막는다
    if (expiresAt - now() < 10_000 || expiresAt > now() + 305_000) reject('주문 카드가 만료됐어요. 다시 말해 주세요.', 409, 'expired');
    const requested = parseUnits(String(amount), 6);
    if (requested < 10_000n || requested > 100_000_000n) reject('주문 수량을 확인해 주세요.');
    const [[policy, { turnover: policyTurnover }], block] = await Promise.all([read(from), client.getBlock({ blockTag: 'latest' })]);
    if (!ready(policy)) reject('이 지갑의 테스트넷 전략을 먼저 승인해 주세요.', 409, 'need_policy');
    if (String(policy.version) !== version) reject('전략이 바뀌었어요. 새 주문 카드로 진행해 주세요.', 409);
    const deadline = BigInt(Math.floor(expiresAt / 1000));
    if (deadline <= block.timestamp) reject('주문 카드가 만료됐어요. 다시 말해 주세요.', 409, 'expired');
    // 11-27 v2 스왑: 매수 = USDT 넣고 WHSK 받기, 매도 = WHSK 넣고 USDT 받기. 카드의 USDT 금액을 HSKSwap 가격으로 넣을 양으로 바꾼다
    const sideN = side === 'buy' ? 0 : 1;
    const [q, dec] = await Promise.all([live(), usdtDecimals()]);
    const price = BigInt(q.dexPrice); // 마이크로 USDT per 1 WHSK
    if (price <= 0n) reject('HSKSwap 가격을 읽지 못했어요. 잠시 뒤 다시 말해 주세요.', 503);
    // 매도 수량은 올림 — 내림이면 1 USDT 주문이 체인에 0.999999 로 남고 0.01 USDT 는 계약 최소 금액에 못 미친다(올려도 환산 금액은 요청과 같다)
    const amountIn = sideN === 0 ? requested * 10n ** BigInt(dec - 6) : (requested * 10n ** 18n + price - 1n) / price;
    const tokenIn = sideN === 0 ? usdt : whsk;
    // 11-28 스튜디오 v3 + 실행 계약 v4: 사고팔 방향은 사용자가 말한 그대로. 계약은 1회·누적 한도, 매수 급락 규칙, 가격 검사,
    // 지갑에 넣을 토큰이 있는지만 본다. 서명 전에 계약에 미리 물어서, 막힐 주문은 바꾸기·승인 없이 바로 보류 기록 거래로 간다
    let decision;
    try {
      const [pd] = await client.readContract({ address: executor, abi: executorAbi, functionName: 'previewDecision', args: [from, sideN, amountIn] });
      decision = Number(pd);
    } catch {
      // 못 읽었으면 여기서 멈춘다 — 그냥 진행하면 막힐 주문에도 바꾸기·승인 서명을 받게 된다
      reject('체인에서 전략 판단을 읽지 못했어요. 잠시 뒤 다시 눌러 주세요.', 503);
    }
    // 최소 수령량 미리보기도 같이(스왑까지 가면 쓴다 — 조회를 한 번 덜 기다린다)
    const swapPreview = client.readContract({ address: executor, abi: executorAbi, functionName: 'previewSwap', args: [sideN, amountIn] }).catch(() => null);
    const [have, allowed] = await Promise.all([tok(tokenIn, 'balanceOf', [from]), tok(tokenIn, 'allowance', [from, executor])]);
    // 넣을 토큰이 모자라 NoRoom(7)이면: 매도는 모자란 만큼만 HSK → WHSK 바꾸기, 매수는 USDT 부터(테스트넷 USDT 는 매도로만 생긴다)
    if ((decision === sideN || decision === 7) && have < amountIn) {
      if (sideN === 0) return fundBuy({ from, policy, policyTurnover, requested, amountIn, have, price, dec, id, deadline });
      const short = amountIn - have;
      if ((await client.getBalance({ address: from })) < short + GAS_RESERVE) {
        reject(`WHSK로 바꿀 테스트 HSK가 모자라요(${Number(formatUnits(short, 18)).toFixed(4)}개 + 가스). 파우셋에서 받아 주세요.`, 409, 'need_hsk');
      }
      return { step: 'wrap', stepText: `HSK ${Number(formatUnits(short, 18)).toFixed(6)}개를 WHSK로 바꾸기`,
        transaction: { from, to: whsk, data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }), value: `0x${short.toString(16)}` } };
    }
    const held = decision === sideN ? null : { decision, text: codes[decision] || '보류' };
    // 사용 승인은 한 번만: 누적 한도(20 USDT)에서 남은 만큼을 토큰 단위로(WHSK 는 가격이 움직일 몫 5% 더). 실행 계약은 매번 이번 주문 양만
    // 가져가고, 내 지갑에서 내가 보낸 주문으로만 가져갈 수 있다(남이 쓸 수 없다)
    if (!held && allowed < amountIn) {
      const left = BigInt(TOTAL_CAP_MICRO) - BigInt(policyTurnover);
      const room = sideN === 0 ? left * 10n ** BigInt(dec - 6) : ((left * 10n ** 18n + price - 1n) / price) * 105n / 100n;
      const allowance = room > amountIn ? room : amountIn;
      return { step: 'approve', stepText: `${sideN === 0 ? 'USDT' : 'WHSK'} 사용 승인(누적 한도 20 USDT까지 한 번만)`,
        transaction: { from, to: tokenIn, data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [executor, allowance] }), value: '0x0' } };
    }
    const pre = await swapPreview;
    const [, floorOut] = pre || await client.readContract({ address: executor, abi: executorAbi, functionName: 'previewSwap', args: [sideN, amountIn] });
    const args = [policy.version, id, sideN, amountIn, floorOut, deadline];
    await simulateSwap(from, args);
    const data = encodeFunctionData({ abi: executorAbi, functionName: 'swapOrder', args });
    return { step: 'swap', held, transaction: { from, to: executor, data, value: '0x0', gas: '0x7a120' }, // 50만(계약 최소 30만 + 여유) · held = 보류로 기록될 주문
      swap: { tokenIn: sideN === 0 ? 'USDT' : 'WHSK', tokenOut: sideN === 0 ? 'WHSK' : 'USDT',
        amountIn: formatUnits(amountIn, sideN === 0 ? dec : 18), minOut: formatUnits(floorOut, sideN === 0 ? 18 : dec), price: Number(price) / 1e6 } };
  }

  // 11-28 사용자 "테스트넷 달러나 HSK로 거래되게": 테스트넷 USDT 는 파우셋이 없다. 매수에 USDT 가 모자라면 지갑의 HSK 로 먼저
  // 모자란 만큼(+4%: 풀 수수료 0.3% · 최소 수령량 1% · 가격 움직임)을 판다. 이것도 실행 계약을 거치는 실제 HSKSwap 매도라 한도에 든다.
  // 단계: (HSK → WHSK 바꾸기) → (WHSK 사용 승인) → 'fund' 매도 → (USDT 사용 승인) → 매수. 바꾸기·승인은 처음 한 번만
  async function fundBuy({ from, policy, policyTurnover, requested, amountIn, have, price, dec, id, deadline }) {
    const unit = 10n ** BigInt(dec - 6);
    const shortMicro = (amountIn - have + unit - 1n) / unit;
    let fundMicro = (shortMicro * 104n) / 100n + 1n;
    if (fundMicro < 10_000n) fundMicro = 10_000n;
    if (fundMicro > 5_000_000n) reject('매수에 쓸 테스트넷 USDT를 만들려면 1회 한도(5 USDT)보다 큰 매도가 필요해요. 더 작은 금액으로 말해 주세요.', 409, 'need_usdt');
    const left = BigInt(TOTAL_CAP_MICRO) - BigInt(policyTurnover);
    if (fundMicro + requested > left) reject('누적 한도(20 USDT)에 남은 몫이 모자라 매수에 쓸 USDT를 만들 수 없어요.', 409, 'need_usdt');
    const fundIn = (fundMicro * 10n ** 18n + price - 1n) / price; // 팔 WHSK
    const [wHave, wAllowed] = await Promise.all([tok(whsk, 'balanceOf', [from]), tok(whsk, 'allowance', [from, executor])]);
    if (wHave < fundIn) {
      const short = fundIn - wHave;
      if ((await client.getBalance({ address: from })) < short + GAS_RESERVE) {
        reject(`매수에 쓸 USDT를 만들 테스트 HSK가 모자라요(${Number(formatUnits(short, 18)).toFixed(4)}개 + 가스). 파우셋에서 받아 주세요.`, 409, 'need_hsk');
      }
      return { step: 'wrap', stepText: `매수에 쓸 USDT를 만들려고 HSK ${Number(formatUnits(short, 18)).toFixed(6)}개를 WHSK로 바꾸기`,
        transaction: { from, to: whsk, data: encodeFunctionData({ abi: tokenAbi, functionName: 'deposit' }), value: `0x${short.toString(16)}` } };
    }
    if (wAllowed < fundIn) {
      const room = ((left * 10n ** 18n + price - 1n) / price) * 105n / 100n;
      return { step: 'approve', stepText: 'WHSK 사용 승인(누적 한도 20 USDT까지 한 번만)',
        transaction: { from, to: whsk, data: encodeFunctionData({ abi: tokenAbi, functionName: 'approve', args: [executor, room > fundIn ? room : fundIn] }), value: '0x0' } };
    }
    let pd;
    try { [pd] = await client.readContract({ address: executor, abi: executorAbi, functionName: 'previewDecision', args: [from, 1, fundIn] }); }
    catch { reject('체인에서 전략 판단을 읽지 못했어요. 잠시 뒤 다시 눌러 주세요.', 503); }
    if (Number(pd) !== 1) reject(`매수에 쓸 USDT를 만들 매도가 '${codes[Number(pd)] || '보류'}'로 막혀요.`, 409, 'need_usdt');
    const [, floorOut] = await client.readContract({ address: executor, abi: executorAbi, functionName: 'previewSwap', args: [1, fundIn] });
    // 같은 카드라도 USDT 잔고가 바뀌면 다른 주문 번호(한 번 더 모자라면 새로 판다) — 같은 번호를 두 번 보내면 계약이 AlreadyHandled 로 막는다
    const fundId = keccak256(stringToHex(`${id}:fund:${have}`));
    const args = [policy.version, fundId, 1, fundIn, floorOut, deadline];
    await simulateSwap(from, args);
    return { step: 'fund', stepText: `매수에 쓸 테스트넷 USDT 만들기: WHSK ${Number(formatUnits(fundIn, 18)).toFixed(6)}개를 약 ${Number(formatUnits(fundMicro, 6)).toFixed(4)} USDT로 매도`,
      transaction: { from, to: executor, data: encodeFunctionData({ abi: executorAbi, functionName: 'swapOrder', args }), value: '0x0', gas: '0x7a120' } };
  }

  async function simulateSwap(from, args, retry = true) {
    try {
      await client.simulateContract({ account: from, address: executor, abi: executorAbi, functionName: 'swapOrder', args });
    } catch (e) {
      const match = e.walk?.((item) => item.data?.errorName);
      const name = match?.data?.errorName;
      // 계약은 한 지갑의 견적 시각이 앞 주문보다 늦어야 받는다 — 앞 주문(예: 매수 자금 만들기 매도)과 같은 블록 시각이면 InvalidQuote.
      // 다음 블록(2초)을 기다렸다가 한 번만 다시 본다(11-28 검수: 메인넷 복사 시험이 가끔 이걸로 실패했다)
      if (name === 'InvalidQuote' && retry) {
        await sleep(2200);
        return simulateSwap(from, args, false);
      }
      if (name === 'InsufficientGas') reject('가스 한도가 모자라요. 다시 주문해 주세요.', 409);
      if (name === 'AlreadyHandled') reject('이미 처리한 주문입니다.', 409);
      if (name === 'ExpiredOrder') reject('주문 카드가 만료됐어요. 다시 말해 주세요.', 409, 'expired');
      if (name === 'InsufficientOutput') reject('가격이 움직여 최소 수령량을 못 맞췄어요. 다시 말해 주세요.', 409);
      if (name === 'TokenCallFailed') reject('토큰 잔고나 사용 승인을 확인해 주세요.', 409);
      // HSKSwap 라우터는 미끄러짐을 Error("Too little received") 문자열로 되돌린다
      if (/too little received/i.test(`${match?.data?.args?.[0] ?? ''} ${e?.shortMessage ?? ''}`)) reject('가격이 움직여 최소 수령량을 못 맞췄어요. 다시 말해 주세요.', 409);
      if (name) reject('전략이나 견적 상태가 바뀌었어요. 다시 말해 주세요.', 409);
      throw e;
    }
  }

  async function receipt({ address, hash, id, action }) {
    const owner = account(address);
    if (!hashPattern.test(hash) || !['policy', 'order', 'setup'].includes(action) || (action === 'order' && !hashPattern.test(id))) {
      reject('거래 해시나 주문 번호가 유효하지 않아요.');
    }
    let r;
    try { r = await client.getTransactionReceipt({ hash }); }
    catch (e) { if (e instanceof TransactionReceiptNotFoundError) return { status: 'pending' }; throw e; }
    // 11-27 스왑 준비 거래(WHSK 바꾸기·토큰 사용 승인): 내 지갑에서 그 토큰 계약으로 보낸 것만
    if (action === 'setup') {
      const toExec = same(r.to, executor);
      if (!same(r.from, owner) || !(same(r.to, whsk) || same(r.to, usdt) || toExec)) reject('이 지갑에서 보낸 준비 거래와 일치하지 않아요.', 409);
      if (toExec) {
        // 매수 자금 만들기 매도: swapOrder 매도만
        let input = null;
        try { input = decodeFunctionData({ abi: executorAbi, data: (await client.getTransaction({ hash })).input }); } catch { /* 아래에서 막는다 */ }
        if (input?.functionName !== 'swapOrder' || Number(input.args[2]) !== 1) reject('이 지갑에서 보낸 준비 거래와 일치하지 않아요.', 409);
      }
      return { status: r.status === 'success' ? 'confirmed' : 'reverted', hash: r.transactionHash };
    }
    // 예전(v1) 실행 계약으로 보낸 주문 영수증도 읽는다(같은 order·OrderRecorded 모양)
    const old = (deployment.previous || []).find((x) => same(r.to, x.executor));
    const target = action === 'policy' ? studio : old ? old.executor : executor;
    if (!same(r.from, owner) || !same(r.to, target)) reject('이 지갑에서 보낸 거래와 일치하지 않아요.', 409);
    const transaction = await client.getTransaction({ hash });
    const abi = action === 'policy' ? policyAbi : executorAbi;
    let input;
    try { input = decodeFunctionData({ abi, data: transaction.input }); }
    catch { reject('주문 거래 데이터가 일치하지 않아요.', 409); }
    if (action === 'order' ? (!['order', 'swapOrder'].includes(input.functionName) || !same(input.args[1], id))
      : (input.functionName !== 'approve' || !same(input.args[0], executor) || !same(input.args[1], reporter))) {
      reject('요청한 주문 또는 정책과 일치하지 않아요.', 409);
    }
    const link = `${chain.blockExplorers.default.url}/tx/${r.transactionHash}`;
    if (r.status !== 'success') return { status: 'reverted', hash, link, message: '테스트넷 거래가 취소됐어요. 토큰은 그대로예요.' };
    const data = eventIn(r, target, abi, action === 'policy' ? 'Approved' : 'OrderRecorded');
    if (!data || !same(data.owner, owner) || (action === 'order' && !same(data.orderId, id))) reject('체인에서 주문 결과를 찾을 수 없어요.', 409);
    // 11-27 실제 스왑이면 넣은 양 → 받은 양
    const swapped = action === 'order' && input.functionName === 'swapOrder' ? eventIn(r, target, abi, 'SwapExecuted') : null;
    let swap = null;
    if (swapped) {
      const dec = await usdtDecimals();
      const inDec = Number(swapped.side) === 0 ? dec : 18;
      const outDec = Number(swapped.side) === 0 ? 18 : dec;
      swap = { side: Number(swapped.side) === 0 ? 'buy' : 'sell', tokenIn: Number(swapped.side) === 0 ? 'USDT' : 'WHSK', tokenOut: Number(swapped.side) === 0 ? 'WHSK' : 'USDT',
        amountIn: formatUnits(swapped.amountIn, inDec), amountOut: formatUnits(swapped.amountOut, outDec) };
    }
    const short = (x) => String(Number(Number(x).toPrecision(4)));
    return { status: 'confirmed', hash, link, decision: data.decision ?? null, swap,
      amount: data.amount === undefined ? null : formatUnits(data.amount, 6),
      message: action === 'policy' ? '테스트넷 전략 승인 완료'
        : swap ? `테스트넷 HSKSwap ${swap.side === 'buy' ? '매수' : '매도'} 완료 · ${short(swap.amountIn)} ${swap.tokenIn} → ${short(swap.amountOut)} ${swap.tokenOut}`
          : `테스트넷 ${input.functionName === 'swapOrder' ? '' : '모의 '}${codes[data.decision] ?? '주문 기록'}` };
  }

  return { config, state, prepare, receipt };
}
