import { $ } from './util.js';

const walletAddress = /^0x[0-9a-f]{40}$/i;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const chainId = '0x85';
const explorer = 'https://testnet-explorer.hskchain.net';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(path, query) {
  const params = query ? `?${new URLSearchParams(query)}` : '';
  const response = await fetch(`/api/hsk/${path}${params}`, { cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '테스트넷 연결을 확인해 주세요.');
  return data;
}

// 서버가 오류 종류(code)를 같이 준다 — 캐릭터가 그 단계의 말을 고른다
async function post(path, body) {
  const response = await fetch(`/api/hsk/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { hskCode: data.code || null });
  return data;
}

// onEvent(event): 흐름의 단계를 무대에 알린다(캐릭터가 말한다 — lib/voice/hsk-voice.js HSK_EVENT_KINDS).
// onState(state): 지갑·전략 상태가 바뀔 때({ owner, ready, gas, target, turnover, hourChangeBps, whsk, usdt }) — 캐릭터가 지금 무엇이 필요한지 알고 말한다
export function mountHskWallet(el, { onEvent = () => {}, onState = () => {} } = {}) {
  const tell = (event) => { try { onEvent(event); } catch { /* 말은 없어도 주문 흐름은 간다 */ } };
  const share = () => {
    try {
      if (agent?.on) {
        const n = (v) => (v == null ? null : Number(v));
        onState({ owner: true, agent: true, ready: true, gas: n(agent.gas), target: n(agent.target), turnover: n(agent.turnover), hourChangeBps: Number(agent.hourChangeBps) || 0, whsk: n(agent.whsk), usdt: n(agent.usdt), price: n(agent.price) });
        return;
      }
      onState({ owner: !!owner, ready: !!policy?.ready, gas: policy ? Number(policy.gas) : null, target: policy ? Number(policy.target) : null,
        turnover: policy ? Number(policy.turnover) : null, hourChangeBps: policy ? Number(policy.hourChangeBps) || 0 : 0,
        whsk: policy?.whsk != null ? Number(policy.whsk) : null, usdt: policy?.usdt != null ? Number(policy.usdt) : null, price: policy?.price != null ? Number(policy.price) : null });
    } catch { /* 위와 같다 */ }
  };
  el.innerHTML = `
    <div class="hsk-heading"><b>HSK 테스트넷</b><button class="tk-mini" type="button" id="hskConnect">지갑 연결</button></div>
    <p id="hskBalance" class="hsk-balance" hidden></p>
    <div class="hsk-agent" id="hskAgent" hidden>
      <label title="켜면 카드가 뜨자마자 라운지의 테스트넷 전용 지갑이 클릭 없이 서명해요. 계약 한도는 그대로예요"><input type="checkbox" id="hskAgentOn"> 에이전트 자동 실행 <span class="muted">(클릭 없이 · 테스트넷 전용 지갑)</span></label>
      <p id="hskAgentInfo" class="hsk-balance"></p>
      <div id="hskAgentFund" class="hsk-agent-fund" hidden><span class="muted">에이전트 지갑에 테스트 HSK를 넣어 주세요</span>
        <button class="tk-mini" type="button" id="hskAgentTopup">내 지갑에서 0.1 HSK 보내기</button>
        <button class="tk-mini" type="button" id="hskAgentCopy">주소 복사</button>
        <a href="https://faucet.hskchain.net/faucet" target="_blank" rel="noopener">파우셋</a></div>
      <div class="hsk-agent-fund" id="hskAgentWarmRow" hidden><button class="tk-mini" type="button" id="hskAgentWarm">시연 준비(한 번)</button><span class="muted">승인·바꾸기·USDT 조금을 미리 — 무대에서는 주문마다 거래 1번</span></div>
    </div>
    <div class="hsk-market" id="hskMarket" hidden></div>
    <p id="hskWalletStatus" class="muted">WHSK 테스트넷 스왑 · “HSK 테스트넷에서 1 USDT 매도해 줘”</p>
    <form id="hskPolicy" hidden><label title="사고팔 방향은 말한 대로예요. 목표 비중은 참고로 기록만 해요">참고 목표 WHSK 비중 <input id="hskTarget" type="number" min="5" max="95" step="1" value="30" required>%</label>
      <button class="tk-mini" type="submit" id="hskApprove">전략 승인</button><span class="muted">방향은 말한 대로 · 1회 5 USDT · 누적 20 USDT · 급락 땐 매수 보류 · 출금 권한 없음(서명은 내 지갑에서)</span></form>
    <a id="hskFaucet" href="https://faucet.hskchain.net/faucet" target="_blank" rel="noopener" hidden>테스트 HSK 받기</a>
    <div class="hsk-ticket" id="hskTicket" hidden><b id="hskOrderTitle"></b>
      <button class="tk-mini" type="button" id="hskSend">지갑에서 주문 승인</button></div>
    <div class="hsk-receipt" id="hskReceipt" aria-live="polite" hidden><b id="hskResult"></b>
      <a id="hskHash" aria-label="테스트넷 거래 해시" target="_blank" rel="noopener"></a>
      <button class="tk-mini" type="button" id="hskRecheck" hidden>거래 다시 조회</button></div>`;

  const find = (id) => $(`#${id}`, el);
  // 11-27 HSKSwap 실시세(메인넷, 읽기만): 가격 · 1시간 변화 · 거래소 대비 차익 신호 · 미끄러짐. 30초마다(화면이 보일 때만)
  const marketBox = find('hskMarket');
  const pctOf = (bps) => (Number.isFinite(bps) ? `${bps > 0 ? '+' : bps < 0 ? '−' : ''}${Math.abs(bps / 100).toFixed(2)}%` : '—');
  const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  async function loadMarket() {
    if (document.hidden) return;
    try {
      const r = await fetch('/api/hsk/market', { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      const m = await r.json();
      const ch = m.twap1h?.changeBps;
      const k = m.impact?.find((x) => x.usd === 1000);
      const arb = m.arb || {};
      const arbLine = arb.state === 'open'
        ? `<b class="up">차익 신호</b> ${arb.dir === 'buy_dex' ? `HSKSwap → ${escHtml(arb.venue)}` : `${escHtml(arb.venue)} → HSKSwap`} ${pctOf(arb.edgeBps)} <span class="muted">($${arb.sizeUsd} · 이체 비용 제외)</span>`
        : arb.state === 'none'
          ? `<span class="muted">차익 없음${Number.isFinite(arb.edgeBps) ? ` · 가장 나은 곳 ${pctOf(arb.edgeBps)}` : ''}</span>`
          : '<span class="muted">거래소 호가를 못 읽어 차익은 모름</span>'; // unknown: '없음'이라고 말하지 않는다
      // 서버가 새로 못 읽으면 마지막 값을 stale 로 준다 — 지금 값처럼 보이지 않게 몇 분 전 값인지 붙인다
      const ageMin = Number.isFinite(m.at) ? Math.floor((Date.now() - m.at) / 60_000) : 0;
      const old = m.stale || ageMin >= 2 ? ` <span class="down">${Math.max(1, ageMin)}분 전 값</span>` : '';
      marketBox.innerHTML = `<div><b>HSKSwap</b> <span class="num">${Number(m.dex.price).toFixed(4)}</span> USDT <span class="${ch > 0 ? 'up' : ch < 0 ? 'down' : 'muted'}" title="풀의 1시간 평균가 대비">1시간 평균 대비 ${pctOf(ch)}</span>${old} <a href="${escHtml(m.links?.pool)}" target="_blank" rel="noopener">풀</a></div>
        <div title="${escHtml(arb.text || '')}">${arbLine}</div>
        <div class="muted">$1,000 미끄러짐 ${k && Number.isFinite(k.buyBps) ? `${(k.buyBps / 100).toFixed(2)}%` : '—'} · APRO ${m.oracle ? `${Number(m.oracle.price).toFixed(4)}${m.oracle.stale ? ` (${Math.round(m.oracle.ageSec / 3600)}시간 전 · 참고)` : ''}` : '못 읽음'} · 메인넷</div>`;
      marketBox.hidden = false;
    } catch {
      marketBox.hidden = true; // 옛 서버(경로 없음)·읽기 실패면 칸을 숨긴다(주문 흐름은 그대로)
    }
  }
  loadMarket();
  const marketTimer = setInterval(loadMarket, 30_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadMarket(); });
  void marketTimer;
  const connect = find('hskConnect');
  const status = find('hskWalletStatus');
  // ---------- 11-28 에이전트 자동 실행(라운지의 테스트넷 전용 지갑이 서명) ----------
  let agent = null; // GET /api/hsk/agent
  const agentBox = find('hskAgent');
  const agentOn = find('hskAgentOn');
  const agentInfo = find('hskAgentInfo');
  const agentFund = find('hskAgentFund');
  const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
  const fx = (v, d) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
  async function loadAgent() {
    try { agent = await get('agent'); } catch { agent = null; }
    if (!agent?.available) { agentBox.hidden = true; agent = null; return; }
    agentBox.hidden = false;
    agentOn.checked = !!agent.on;
    agentInfo.textContent = agent.error ? `에이전트 지갑 ${short(agent.address)} · ${agent.error}`
      : `에이전트 지갑 ${short(agent.address)} · HSK ${fx(agent.gas, 4)} · WHSK ${fx(agent.whsk, 4)} · USDT ${fx(agent.usdt, 2)} · 누적 ${fx(agent.turnover, 2)} / 20 USDT${agent.busy ? ' · 처리 중' : ''}`;
    agentFund.hidden = !(agent.on && Number(agent.gas) < 0.02);
    find('hskAgentWarmRow').hidden = !(agent.on && Number(agent.gas) >= 0.01);
    if (agent.on) share();
    paint();
  }
  agentOn.addEventListener('change', async () => {
    const want = agentOn.checked;
    if (want && !window.confirm('에이전트 자동 실행을 켤까요?\n\n카드가 뜨면 클릭 없이 라운지의 HSK 테스트넷 전용 지갑이 바로 서명해 보내요. 테스트넷(가치 없는 토큰)에서만, 계약 한도(1회 5 · 누적 20 USDT) 안에서만 움직여요.')) { agentOn.checked = false; return; }
    let failed = null;
    try { await post('agent/mode', { on: want, ...(want ? { confirm: true } : {}) }); } catch (e) { failed = e; }
    await loadAgent(); // 체크박스는 서버 상태 그대로
    if (failed) { explain(`자동 실행을 ${want ? '켜지' : '끄지'} 못했어요: ${errorText(failed)}`); return; }
    if (!want) await (owner ? refresh() : Promise.resolve()).catch(() => {});
    share();
    explain(want ? '에이전트 자동 실행 켜짐 · "HSK 1 테더 매수해 줘"처럼 분명한 주문은 바로, 나머지는 한 번 되묻고 보내요' : '에이전트 자동 실행 꺼짐 · 주문은 내 지갑에서 서명해요');
  });
  find('hskAgentCopy').addEventListener('click', () => { navigator.clipboard?.writeText(agent?.address || '').then(() => explain('에이전트 지갑 주소를 복사했어요. 파우셋에 붙여 넣으면 돼요.')).catch(() => explain(agent?.address || '')); });
  find('hskAgentTopup').addEventListener('click', async () => {
    if (!agent?.address) return;
    if (!owner || !provider) { explain('먼저 [지갑 연결]로 내 지갑을 연결해 주세요. 거기서 에이전트 지갑으로 보내요.'); return; }
    try {
      await ensureChain();
      await sameWallet(owner);
      const before = Number(agent.gas) || 0;
      const hash = await sendTx({ from: owner, to: agent.address, value: '0x16345785d8a0000', data: '0x' }); // 0.1 HSK
      explain('에이전트 지갑으로 0.1 HSK 보냈어요 · 확인 중');
      let arrived = false;
      for (let k = 0; k < 20 && !arrived; k++) { await sleep(1500); await loadAgent(); arrived = Number(agent?.gas) > before + 0.05; }
      showReceipt({ hash }, arrived ? '에이전트 지갑 충전 완료' : '보낸 거래를 아직 확인하지 못했어요. 잠시 뒤 잔고를 봐 주세요.');
    } catch (e) { explain(errorText(e)); }
  });
  // 에이전트 일(주문·준비)을 줄 단위로 읽는다: 보낸 순간 링크를 띄우고, 마지막 줄이 결과
  async function agentStream(path, body, onLine) {
    const response = await fetch(`/api/hsk/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || `HTTP ${response.status}`), { hskCode: data.code || null });
    }
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let final = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf('\n')) >= 0) {
        const raw = buf.slice(0, cut).trim();
        buf = buf.slice(cut + 1);
        if (!raw) continue;
        let o;
        try { o = JSON.parse(raw); } catch { continue; }
        if (o.final) final = o; else onLine(o);
      }
    }
    if (!final) throw new Error('에이전트 응답이 끊겼어요. 잔고를 확인해 주세요.');
    if (!final.ok) throw Object.assign(new Error(final.error), { hskCode: final.code || null });
    return final.result;
  }
  find('hskAgentWarm').addEventListener('click', async () => {
    if (busy || !agent?.on) return;
    busy = true;
    paint();
    const t0 = Date.now();
    try {
      const r = await agentStream('agent/warmup', {}, (o) => showReceipt({ hash: o.hash || '' }, `시연 준비 · ${o.text}${o.sent && !o.done ? ' · 보냄' : o.done ? ' · 완료' : ''}`));
      const ready = r.buyReady && r.sellReady ? '이제 주문마다 거래 1번' : r.sellReady ? '매도는 거래 1번 · 매수는 USDT 만들기가 한 번 더 붙어요' : 'HSK가 모자라 일부만 준비했어요 · 충전 뒤 다시 눌러 주세요';
      showReceipt({ hash: '' }, `시연 준비 끝(${((Date.now() - t0) / 1000).toFixed(0)}초) · WHSK ${Number(r.whsk).toFixed(4)} · USDT ${Number(r.usdt).toFixed(2)} · ${ready}`);
    } catch (e) { showReceipt({ hash: '' }, errorText(e)); }
    finally { busy = false; await loadAgent(); paint(); }
  });
  // 서버가 에이전트 지갑으로 단계마다 서명해 보낸다(결과는 캐릭터가 말한다). clicked = 사용자가 [에이전트로 보내기]를 직접 누름.
  // 서버는 음성이 만든 카드 번호만 받고, 분명한 주문(card.auto)이 아니면 "응"이나 이 버튼이 있어야 보낸다(lib/hsk-cards.js)
  let queued = null; // 앞 주문을 처리하는 동안 온 카드 한 장(끝나면 이어서)
  async function agentRun(card, clicked = false) {
    if (busy) {
      queued = { card, clicked };
      showReceipt({ hash: '' }, '앞 주문을 처리하는 중이에요 · 끝나면 이어서 보낼게요');
      return;
    }
    busy = true;
    paint();
    showReceipt({ hash: '' }, `에이전트 지갑이 처리 중이에요 · ${card.side === 'buy' ? '매수' : '매도'} ${card.amount} USDT(서명·전송 자동)`);
    // 시작 말은 캐릭터가 이미 했다("에이전트 지갑으로 바로 보낼게") — 결과만 말한다
    try {
      const t0 = Date.now();
      const r = await agentStream('agent/order', { id: card.id, ...(clicked ? { confirm: true } : {}) },
        (o) => showReceipt({ hash: o.hash || '' }, `에이전트 · ${o.text}${o.sent && !o.done ? ' · 보냄' : o.done && o.step !== 'swap' ? ' · 완료' : ''}`));
      const seconds = (Date.now() - t0) / 1000;
      if (order?.id === card.id) order = null;
      if (r.status === 'confirmed') {
        const steps = (r.steps || []).filter((x) => x.done && x.step !== 'swap').length;
        showReceipt({ hash: r.hash }, `${r.message}${steps ? ` · 준비 ${steps}단계도 자동으로` : ''} · ${seconds.toFixed(1)}초`);
        tell({ kind: 'confirmed', decision: r.decision == null ? null : Number(r.decision), amount: Number(r.amount) || Number(card.amount) || null, hash: r.hash });
      } else if (r.status === 'reverted') {
        showReceipt({ hash: r.hash }, r.message || '테스트넷 거래가 취소됐어요. 토큰은 그대로예요.');
        tell({ kind: 'reverted' });
      } else {
        showReceipt({ hash: r.hash || '' }, '보낸 거래를 아직 확인하지 못했어요. 잠시 뒤 잔고를 봐 주세요.');
        tell({ kind: 'agent_failed' });
      }
    } catch (e) {
      showReceipt({ hash: '' }, errorText(e));
      if (order?.id === card.id && e?.hskCode !== 'expired') order = null; // 서버 장부에서 이미 꺼낸 카드는 다시 못 보낸다
      if (e?.hskCode === 'need_gas') tell({ kind: 'need_gas' });
      else if (['expired', 'need_policy'].includes(e?.hskCode)) tell({ kind: e.hskCode });
      else tell({ kind: 'agent_failed' }); // 그 밖의 실패도 캐릭터가 알린다("주문 됐어?"에 앞 성공으로 답하지 않게)
    } finally {
      busy = false;
      await loadAgent();
      paint();
      const next = queued;
      queued = null;
      if (next && agent?.on) agentRun(next.card, next.clicked);
    }
  }
  const balanceLine = find('hskBalance');
  // 잔고는 다른 곳(탐색기·다른 탭)에서도 바뀌니 30초마다 새로 읽는다(화면이 보이고, 주문 중이 아닐 때만)
  setInterval(() => { if (owner && !busy && !document.hidden) refresh().catch(() => {}); }, 30_000);
  setInterval(() => { if (!busy && !document.hidden) loadAgent(); }, 30_000);
  const policyForm = find('hskPolicy');
  const target = find('hskTarget');
  const approve = find('hskApprove');
  const send = find('hskSend');
  const ticket = find('hskTicket');
  const outcome = find('hskReceipt');
  const result = find('hskResult');
  const hash = find('hskHash');
  const recheck = find('hskRecheck');
  let provider, config, owner, policy, order, last, visibleReceipt;
  let busy = false;
  let unspoken = null; // 이 화면에서 보냈는데 결과를 아직 말하지 못한 거래 { hash, spoken } — 다시 조회해서 결과가 나오면 그때 말한다
  let walletEpoch = 0;
  let expiry;
  const walletKey = (address) => `td.hsk133.receipt.${address}`;
  const explain = (message) => { status.textContent = message; };
  // 4100: 지갑이 이 계정·네트워크를 이 사이트에 허락하지 않았다(잠김·연결 만료·네트워크 권한) — 영어 원문 대신 할 일을 말한다
  const errorText = (error) => Number(error?.code) === 4001 ? '지갑에서 승인을 취소했어요.'
    : Number(error?.code) === 4100 ? '지갑이 이 사이트 연결을 허락하지 않았어요. 지갑 잠금을 풀고 [지갑 연결]을 다시 눌러 주세요.'
      : (error?.message || '지갑 거래를 확인하지 못했어요.');

  function showReceipt(item, text, canRetry = false) {
    visibleReceipt = item && hashPattern.test(item.hash) ? item : null;
    outcome.hidden = !item;
    if (!item) return;
    result.textContent = text;
    hash.hidden = !item.hash;
    if (hashPattern.test(item.hash)) {
      hash.textContent = item.hash;
      hash.href = `${explorer}/tx/${item.hash}`;
    }
    recheck.hidden = !canRetry;
  }

  function save(item) {
    try { localStorage.setItem(walletKey(item.address), JSON.stringify(item)); } catch { /* Storage is optional. */ }
    if (item.address === owner) last = item;
  }

  function paint() {
    policyForm.hidden = !owner;
    find('hskFaucet').hidden = !policy || Number(policy.gas) > 0;
    connect.textContent = owner ? `${owner.slice(0, 6)}…${owner.slice(-4)}` : '지갑 연결';
    connect.title = owner ? '누르면 지갑에 다시 로그인해요(계정 다시 고르기)' : '';
    connect.disabled = busy;
    approve.textContent = policy?.ready ? '전략 다시 승인' : '전략 승인';
    approve.disabled = busy || !policy || Number(policy.gas) <= 0;
    send.disabled = busy || !policy?.ready || Number(policy.gas) <= 0 || !order || order.expiresAt <= Date.now();
    if (agent?.on) { send.disabled = busy || !order || order.expiresAt <= Date.now(); send.textContent = busy ? '에이전트 실행 중' : '에이전트로 보내기'; } else send.textContent = '지갑에서 주문 승인';
    if (order) find('hskOrderTitle').textContent = `WHSK ${config?.swap ? '' : '모의 '}${order.side === 'buy' ? '매수' : '매도'} · ${order.amount} USDT${config?.swap ? ' · HSKSwap 스왑' : ''}${order.expiresAt <= Date.now() ? ' · 만료' : ''}`;
    ticket.hidden = !order;
  }

  async function refresh({ resetTarget = false } = {}) {
    const address = owner;
    const epoch = walletEpoch;
    const current = await get('state', { address });
    if (epoch !== walletEpoch) return;
    policy = current;
    share();
    if (resetTarget) target.value = current.target;
    // 11-28 사용자 "현재 테스트넷 잔고도 뜨게": 연결돼 있으면 승인 전이어도 잔고 줄은 늘 보인다
    const fix = (v, d) => (v == null || !Number.isFinite(Number(v)) ? '—' : Number(v).toFixed(d));
    balanceLine.hidden = false;
    balanceLine.textContent = `테스트넷 잔고 · HSK ${fix(current.gas, 4)} · WHSK ${fix(current.whsk, 4)} · USDT ${fix(current.usdt, 2)}${current.weight != null ? ` · WHSK 비중 ${current.weight}%` : ''}`;
    if (Number(current.gas) <= 0) explain('연결됐어요. 이 지갑에 가스용 테스트 HSK가 필요해요.');
    else if (current.ready) explain(`전략 승인됨 · 사용 ${current.turnover} / 20 USDT · 방향은 말한 대로`);
    else explain('연결됐어요. 테스트넷 전략을 한 번 승인해 주세요.');
    paint();
  }

  // spoken: 이 화면에서 방금 보낸 거래일 때만({ target | amount }) — 결과를 캐릭터가 말한다. 새로 고친 뒤 다시 조회한 옛 영수증은 말하지 않는다
  async function verify(item, spoken = null) {
    const epoch = walletEpoch;
    const active = () => epoch === walletEpoch && item.address === owner;
    for (let attempt = 0; attempt < 25 && active(); attempt++) {
      const info = await get('receipt', item);
      if (!active()) return;
      if (info.status !== 'pending') {
        if (item.action === 'order') save({ ...item, result: info });
        if (unspoken?.hash === item.hash) unspoken = null;
        if (spoken) {
          if (info.status === 'reverted') tell({ kind: 'reverted' });
          else if (item.action === 'policy') tell({ kind: 'policy_done', target: spoken.target });
          else tell({ kind: 'confirmed', decision: info.decision == null ? null : Number(info.decision), amount: Number(info.amount) || Number(spoken.amount) || null, hash: item.hash });
          spoken = null;
        }
        showReceipt(item, info.message + (info.amount && info.amount !== '0' ? ` · ${info.amount} USDT` : ''));
        await refresh({ resetTarget: item.action === 'policy' });
        return;
      }
      showReceipt(item, '테스트넷에서 거래 확인 중');
      await sleep(700);
    }
    if (active()) showReceipt(item, '아직 영수증을 받지 못했어요.', true);
  }

  async function useAccount(value) {
    const address = walletAddress.test(value) ? value.toLowerCase() : null;
    if (address !== owner) {
      if (owner) order = null;
      owner = address;
      policy = null;
      last = null;
      walletEpoch++;
      showReceipt(null);
      share();
      if (owner) {
        try { last = JSON.parse(localStorage.getItem(walletKey(owner)) || 'null'); } catch { /* Invalid cached state. */ }
      }
    }
    paint();
    if (!owner) { explain('HSK 테스트넷 · 지갑을 연결해 주세요.'); return; }
    await refresh({ resetTarget: true });
    if (last?.address === owner && hashPattern.test(last.hash) && last.action === 'order') {
      showReceipt(last, last.result?.message || '테스트넷에서 거래 확인 중', !last.result);
    }
  }

  async function ensureChain() {
    if (await provider.request({ method: 'eth_chainId' }) === chainId) return;
    try { await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
    catch (e) {
      if (Number(e.code) !== 4902) throw e;
      const { chainName, nativeCurrency, rpcUrls, blockExplorerUrls } = config;
      await provider.request({ method: 'wallet_addEthereumChain', params: [{ chainId, chainName, nativeCurrency, rpcUrls, blockExplorerUrls }] });
      if (await provider.request({ method: 'eth_chainId' }) !== chainId) {
        await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
      }
    }
    if (await provider.request({ method: 'eth_chainId' }) !== chainId) throw new Error('지갑에서 HSK 테스트넷을 선택해 주세요.');
  }

  // relogin: 이미 연결돼 있어도 지갑의 계정 고르기·잠금 해제 창을 다시 띄운다(wallet_requestPermissions). 못 쓰는 지갑이면 보통 연결로
  async function bindProvider(requestAccess, { relogin = false } = {}) {
    const injected = window.ethereum;
    if (!injected?.request) throw new Error('MetaMask 등 EVM 지갑이 있는 브라우저에서 열어 주세요.');
    if (relogin) {
      try { await injected.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] }); }
      catch (e) { if (Number(e?.code) === 4001) throw e; /* 지원하지 않으면 아래 eth_requestAccounts 로 */ }
    }
    const [address] = await injected.request({ method: requestAccess ? 'eth_requestAccounts' : 'eth_accounts' });
    if (!address) return;
    if (!provider) {
      provider = injected;
      provider.on?.('accountsChanged', ([value]) => { useAccount(value).catch((e) => explain(errorText(e))); });
      provider.on?.('chainChanged', (next) => {
        if (next !== chainId) explain('주문하려면 HSK 테스트넷을 선택해 주세요.');
        else if (owner) refresh().catch((e) => explain(errorText(e)));
      });
    }
    config ??= await get('config');
    if (requestAccess) await ensureChain();
    await useAccount(address);
  }

  // 서명 직전: 처음 누른 그 지갑·HSK 테스트넷 그대로인지
  // 11-28 "The requested account and/or method has not been authorized by the user"(4100): 서명 직전에 연결을 다시 받는다.
  // 이미 연결된 사이트면 창 없이 바로 돌아오고, 잠겨 있으면 지갑이 잠금 해제·연결 창을 띄운다
  async function authorize(address) {
    const accounts = await provider.request({ method: 'eth_requestAccounts' });
    const picked = (accounts || []).find((a) => a?.toLowerCase() === address);
    if (!picked) throw new Error('지갑에서 선택된 계정이 바뀌었어요. 처음 연결한 계정으로 바꾼 뒤 다시 주문해 주세요.');
    return picked; // 지갑이 준 그대로의 주소(대소문자 포함)로 보낸다
  }
  async function sendTx(tx) {
    const from = await authorize(tx.from.toLowerCase());
    try {
      return await provider.request({ method: 'eth_sendTransaction', params: [{ ...tx, from }] });
    } catch (e) {
      if (Number(e?.code) !== 4100) throw e;
      // 계정은 허락됐는데 네트워크 권한이 없을 때가 있다 — HSK 테스트넷으로 다시 맞추고 한 번만 다시
      await ensureChain();
      await authorize(tx.from.toLowerCase());
      return provider.request({ method: 'eth_sendTransaction', params: [{ ...tx, from }] });
    }
  }

  async function sameWallet(address) {
    let [selected] = await provider.request({ method: 'eth_accounts' });
    // 잠겨 있거나 연결이 풀리면 빈 목록이 온다 — 연결을 다시 받아 본다(이미 연결돼 있으면 창이 안 뜬다)
    if (!selected) [selected] = await provider.request({ method: 'eth_requestAccounts' });
    if (owner !== address || selected?.toLowerCase() !== address || await provider.request({ method: 'eth_chainId' }) !== chainId) {
      throw new Error('활성 지갑 또는 네트워크가 바뀌었어요.');
    }
  }

  async function transact(action) {
    if (busy || !owner) return;
    const address = owner;
    const currentOrder = action === 'order' ? order : null;
    if (action === 'order' && (!currentOrder || send.disabled)) return;
    busy = true;
    paint();
    let item;
    try {
      await ensureChain();
      const input = action === 'policy' ? { target: Number(target.value) } : { ...currentOrder, version: policy.version };
      let prep = await post('prepare', { address, action, ...input });
      // 11-27 v2 스왑: 서버가 준비 거래(HSK → WHSK 바꾸기 · 토큰 사용 승인)를 먼저 주면 하나씩 서명받고 다시 묻는다.
      // 옛 서버는 step 이 없다 = 바로 주문 거래
      const low = (x) => String(x || '').toLowerCase();
      for (let n = 0; prep.step && prep.step !== 'swap'; n++) {
        if (n >= 5) throw new Error('준비 단계가 끝나지 않았어요. 다시 말해 주세요.');
        const tx = prep.transaction;
        const isWrap = prep.step === 'wrap' && low(tx?.to) === low(config.whsk) && /^0x[0-9a-f]+$/i.test(tx?.value || '') && tx.value !== '0x0';
        const isApprove = prep.step === 'approve' && [low(config.whsk), low(config.usdt)].includes(low(tx?.to)) && tx.value === '0x0';
        // 11-28 매수에 USDT 가 모자라면 HSK 로 먼저 USDT 를 만드는 매도(실행 계약으로 가는 swapOrder, 가스 고정)
        const isFund = prep.step === 'fund' && low(tx?.to) === low(config.executor) && tx.value === '0x0';
        if (!tx || tx.from !== address || !(isWrap || isApprove || isFund)) throw new Error('준비 거래 대상을 확인할 수 없어요.');
        await sameWallet(address); // 준비 거래도 다른 네트워크·계정으로 나가면 안 된다(바꾸기는 HSK 가 실려 있다)
        showReceipt({ hash: '' }, `${prep.stepText} · 지갑에서 서명해 주세요`);
        const setupHash = await sendTx(tx);
        if (!hashPattern.test(setupHash)) throw new Error('지갑이 거래 해시를 반환하지 않았어요.');
        let ok = false;
        for (let k = 0; k < 40 && !ok; k++) {
          showReceipt({ hash: setupHash }, `${prep.stepText} · 테스트넷에서 확인 중`);
          const info = await get('receipt', { address, hash: setupHash, action: 'setup' });
          if (info.status === 'reverted') throw new Error(`${prep.stepText} 거래가 실패했어요.`);
          ok = info.status === 'confirmed';
          if (!ok) await sleep(700); // 테스트넷 블록 2초 — 0.7초마다 보면 한 블록 안에 안다
        }
        if (!ok) throw new Error('준비 거래 확인이 늦어요. 잠시 뒤 다시 주문해 주세요.');
        // 영수증은 나왔는데 잔고·승인 읽기가 한 박자 늦으면 서버가 같은 단계를 또 준다 — 바로 다시 서명받지 않고 잠깐 기다려 본다
        const done = prep.step;
        prep = await post('prepare', { address, action, ...input });
        for (let w = 0; w < 6 && prep.step === done; w++) {
          await sleep(1500);
          prep = await post('prepare', { address, action, ...input });
        }
      }
      const { transaction } = prep;
      const expected = action === 'policy' ? config.studio : config.executor;
      await sameWallet(address);
      if (transaction.to !== expected || transaction.from !== address || transaction.value !== '0x0') throw new Error('거래 대상을 확인할 수 없어요.');
      showReceipt({ hash: '' }, prep.held ? `이번 주문은 '${prep.held.text}'로 체인에 기록돼요(토큰은 그대로) · 지갑에서 서명을 기다리는 중` : '지갑에서 서명을 기다리는 중');
      tell({ kind: 'signing' });
      const txHash = await sendTx(transaction);
      if (!hashPattern.test(txHash)) throw new Error('지갑이 거래 해시를 반환하지 않았어요.');
      item = { address, action, hash: txHash, ...(currentOrder ? { id: currentOrder.id } : {}) };
      if (currentOrder) {
        if (order?.id === currentOrder.id) order = null;
        save(item);
      }
      tell({ kind: 'pending' });
      const spoken = action === 'policy' ? { target: input.target } : { amount: currentOrder.amount };
      unspoken = { hash: item.hash, spoken }; // 영수증이 늦어 여기서 못 말하면 '거래 다시 조회' 때 말한다
      await verify(item, spoken);
    } catch (e) {
      if (address === owner) showReceipt(item || { hash: '' }, errorText(e), !!item);
      // 지갑에서 취소 · 전략이 반대 방향을 요구 · 카드 만료 · 전략 미승인 — 그 밖의 오류는 화면 글로만
      if (Number(e?.code) === 4001) tell({ kind: 'rejected' });
      else if (['wrong_side', 'expired', 'need_policy'].includes(e?.hskCode)) tell({ kind: e.hskCode });
    } finally {
      busy = false;
      paint();
    }
  }

  connect.addEventListener('click', async () => {
    busy = true;
    paint();
    // 11-28 사용자: 연결된 주소를 누르면 지갑에 다시 로그인
    const wasConnected = !!owner;
    try {
      if (wasConnected) explain('지갑에서 계정을 다시 골라 주세요.');
      await bindProvider(true, { relogin: wasConnected });
      if (wasConnected && owner) explain(`다시 연결했어요 · ${owner.slice(0, 6)}…${owner.slice(-4)}`);
      if (owner) await refresh();
    } catch (e) { explain(errorText(e)); }
    finally { busy = false; paint(); }
  });
  policyForm.addEventListener('submit', (e) => { e.preventDefault(); transact('policy'); });
  send.addEventListener('click', () => (agent?.on && order ? agentRun(order, true) : transact('order')));
  recheck.addEventListener('click', async () => {
    const item = visibleReceipt;
    if (!item || busy) return;
    busy = true;
    recheck.hidden = true;
    paint();
    try { await verify(item, unspoken?.hash === item.hash ? unspoken.spoken : null); }
    catch (e) { if (owner === item.address) showReceipt(item, errorText(e), true); }
    finally { busy = false; paint(); }
  });
  if (window.ethereum?.request) bindProvider(false).catch((e) => explain(errorText(e)));
  loadAgent();

  return {
    showOrder(card) {
      clearTimeout(expiry);
      order = card;
      expiry = setTimeout(() => {
        // 보내지 못한 채 시간이 지났다(보낸 주문은 order 가 비어 있다)
        if (order?.id === card.id && !busy) tell({ kind: 'expired' });
        paint();
      }, Math.max(0, order.expiresAt - Date.now()) + 100);
      if (agent?.on) {
        paint();
        if (card.auto === true) agentRun(card);
        else explain(`에이전트가 물어봤어요: ${card.side === 'buy' ? '매수' : '매도'} ${card.amount} USDT · "응"이라고 말하거나 [에이전트로 보내기]를 누르면 보내요`);
        return;
      }
      if (!owner) explain('주문이 준비됐어요. HSK 테스트넷 지갑을 연결해 주세요.');
      paint();
    },
    // 에이전트 모드에서 되물은 카드를 "아니"로 접었다
    cancelOrder(id) {
      if (order?.id !== id) return;
      clearTimeout(expiry);
      order = null;
      explain('주문 카드를 접었어요. 보내지 않았어요.');
      paint();
    },
    // 캐릭터가 말로 정한 목표 비중을 승인 칸에 채운다(승인은 사용자가 버튼과 지갑에서 한다)
    setTarget(value) {
      const v = Math.round(Number(value));
      if (!Number.isInteger(v) || v < 5 || v > 95) return false;
      target.value = v;
      policyForm.classList.remove('hsk-filled');
      void policyForm.offsetWidth;
      policyForm.classList.add('hsk-filled');
      return true;
    },
    shareState: share,
  };
}
