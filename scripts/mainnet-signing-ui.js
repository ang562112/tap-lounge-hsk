const byId = (id) => document.getElementById(id);
// The v1 page is Korean; the v2 page (lang="en") uses the English text.
const english = document.documentElement.lang === 'en';
const t = (ko, en) => (english ? en : ko);
const hexHash = /^0x[0-9a-f]{64}$/i;
const hexAddress = /^0x[0-9a-f]{40}$/i;
const chainId = '0xb1';
// Each deploy button names its contract in data-step, and data-after names a step that must be confirmed first.
const steps = [...document.querySelectorAll('button[data-step]')].map((button) => [button.dataset.step, button, byId(`${button.id}Proof`)]);
const firstStep = steps[0][0];
const connect = byId('connect');
const progress = byId('progress');
const recovered = byId('recover');
const recovery = byId('recovery');
const providerSelect = byId('walletProvider');
const found = new Map();
let data, provider, address, walletAccount, balance, selectedChain, prepared, walletError;
let busy = false;

async function api(path, body) {
  const response = await fetch(`/api/${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || t('다시 조회해 주세요.', 'Check again.'));
  return value;
}

const equalAddress = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

function withLink(el, href, text) {
  const link = document.createElement('a');
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = text;
  el.append(link);
}

function paint() {
  if (!data) return;
  connect.disabled = busy;
  connect.textContent = address ? t('지갑 권한 다시 요청', 'Request wallet access again') : t('지갑 연결', 'Connect wallet');
  byId('account').textContent = address ? `${address}${balance == null ? '' : ` · ${balance} HSK`}` : t('배포 지갑을 연결해 주세요.', 'Connect the deploying wallet.');
  for (const [name, button, proof] of steps) {
    const p = data.contracts[name];
    proof.hidden = !p;
    if (p && !proof.childElementCount) {
      withLink(proof, p.contractUrl, p.address);
      withLink(proof, p.transactionUrl, t('거래 영수증', 'Deployment receipt'));
      const reporter = data.contracts.HskLiveQuoteReporter;
      if (reporter && p.reporter && equalAddress(p.reporter, reporter.address)) {
        withLink(proof, reporter.contractUrl, `${t('가격 보고자', 'Price reporter')} ${reporter.address}`);
      }
    }
    if (p) button.textContent = t('배포 확인됨', 'Deployment confirmed');
    const after = button.dataset.after;
    button.disabled = Boolean(busy || !address || selectedChain !== chainId || Number(balance) <= 0 || balance == null
      || p || data.signing || data.pending || (after && !data.contracts[after]));
  }
  recovery.hidden = busy || !data.signing || Boolean(prepared);
  byId('signature').hidden = !prepared;
  byId('sign').disabled = busy || !address || selectedChain !== chainId || prepared?.transaction.from !== address;
  byId('discard').disabled = busy;
  providerSelect.disabled = busy || Boolean(prepared);
}

function showArgs() {
  const list = byId('deployArgs');
  if (!list || !data.deployArgs) return;
  list.replaceChildren();
  for (const [name, value] of Object.entries(data.deployArgs)) {
    const term = document.createElement('dt');
    term.textContent = name;
    const detail = document.createElement('dd');
    detail.textContent = String(value);
    list.append(term, detail);
  }
}

async function refresh() {
  data = await api('status');
  showArgs();
  if (steps.every(([name]) => data.contracts[name])) {
    progress.textContent = t('두 계약의 메인넷 영수증과 배포 코드를 확인했습니다.',
      'Mainnet receipts, deployed code and wiring confirmed for the studio, the executor and its price reporter.');
  } else if (data.pending) progress.textContent = `${t('메인넷 거래 확인 중', 'Checking the mainnet transaction')} · ${data.pending.hash}`;
  else if (walletError) progress.textContent = walletError;
  else if (prepared) {
    progress.textContent = t(`배포 거래가 준비됐어요. 실행 가스 예상 ${Number(prepared.estimatedExecutionHsk).toFixed(3)} HSK.`,
      `The deployment is ready. Estimated gas ${Number(prepared.estimatedExecutionHsk).toFixed(3)} HSK.`);
  } else if (data.signing) progress.textContent = t('배포 거래가 아직 확인되지 않았어요.', 'The deployment transaction is not confirmed yet.');
  else if (data.failed) progress.textContent = t('메인넷에서 배포 거래가 실패했어요. 지갑의 거래 상세를 확인해 주세요.', 'The deployment failed on mainnet. Check the transaction in your wallet.');
  else if (steps.length > 1 && data.contracts[firstStep]) {
    progress.textContent = t('전략 계약이 확인됐어요. 이제 지갑 실행 계약에 서명해 주세요.', 'The studio is confirmed. Now sign the executor deployment.');
  }
  paint();
}

async function updateWallet(accounts) {
  const expected = data?.signing?.from ?? data?.contracts[firstStep]?.deployer;
  const connected = accounts?.find((account) => account.toLowerCase() === expected) ?? accounts?.[0];
  walletAccount = hexAddress.test(connected) ? connected : null;
  address = walletAccount?.toLowerCase() ?? null;
  selectedChain = provider ? await provider.request({ method: 'eth_chainId' }) : null;
  balance = address ? (await api(`balance?address=${encodeURIComponent(address)}`)).balance : null;
  if (address && Number(balance) <= 0 && !data?.pending) progress.textContent = t('이 지갑에 메인넷 가스용 HSK가 필요합니다.', 'This wallet needs mainnet HSK for gas.');
  paint();
}

async function switchToMainnet() {
  if (await provider.request({ method: 'eth_chainId' }) === chainId) return;
  try { await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] }); }
  catch (e) {
    if (Number(e.code) !== 4902) throw e;
    await provider.request({ method: 'wallet_addEthereumChain', params: [data.config] });
    if (await provider.request({ method: 'eth_chainId' }) !== chainId) {
      await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
    }
  }
  if (await provider.request({ method: 'eth_chainId' }) !== chainId) throw new Error(t('지갑에서 HSK Chain 메인넷 177을 선택해 주세요.', 'Select HSK Chain mainnet (177) in your wallet.'));
}

const providerErrors = english ? {
  4001: 'You cancelled in the wallet.', 4100: 'Allow account access in the wallet. Press "Request wallet access again" and pick the deploying account.',
  4200: 'This wallet cannot deploy from the browser. Choose a Chrome extension wallet.',
  '-32002': 'A wallet request is already open. Click the wallet extension icon at the top of the browser.',
} : {
  4001: '지갑에서 확인을 취소했어요.', 4100: '지갑에서 계정 권한을 허용해 주세요. ‘지갑 권한 다시 요청’을 눌러 배포 계정을 선택하세요.',
  4200: '이 지갑은 브라우저에서 배포하는 기능을 지원하지 않아요. Chrome 확장 지갑을 선택해 주세요.',
  '-32002': '지갑에 확인 요청이 이미 열려 있어요. 브라우저 상단의 지갑 확장 아이콘을 눌러 주세요.',
};
const codeOf = (error) => Number(error?.data?.originalError?.code ?? error?.code);
function showError(error, stage) {
  const code = codeOf(error);
  walletError = providerErrors[code] || String(error?.message || t('지갑 응답을 확인하지 못했어요.', 'No usable answer from the wallet.'))
    .replace(/0x[0-9a-f]{65,}/gi, t('거래 데이터', 'transaction data')).slice(0, 220);
  if (Number.isFinite(code)) walletError += ` (${code})`;
  if (stage) walletError = `${stage} · ${walletError}`;
  progress.textContent = walletError;
}

async function requestAccounts() {
  try {
    await provider.request({ method: 'wallet_requestPermissions', params: [{ eth_accounts: {} }] });
  } catch (e) {
    if (![4200, -32601].includes(codeOf(e))) throw e;
    return provider.request({ method: 'eth_requestAccounts' });
  }
  const accounts = await provider.request({ method: 'eth_accounts' });
  return accounts?.length ? accounts : provider.request({ method: 'eth_requestAccounts' });
}

window.addEventListener('eip6963:announceProvider', ({ detail }) => {
  const info = detail?.info;
  if (!info?.uuid || !info.name || !detail.provider?.request || found.has(info.uuid)) return;
  found.set(info.uuid, detail.provider);
  if (found.size === 1) providerSelect.replaceChildren(new Option(t('지갑 선택', 'Choose a wallet'), ''));
  const option = document.createElement('option');
  option.value = info.uuid;
  option.textContent = info.name;
  providerSelect.append(option);
  byId('walletChoice').hidden = false;
});
window.dispatchEvent(new Event('eip6963:requestProvider'));
providerSelect.addEventListener('change', () => {
  provider = null;
  address = null;
  walletAccount = null;
  balance = null;
  selectedChain = null;
  walletError = null;
  paint();
});

connect.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  walletError = null;
  paint();
  let stage = t('계정 연결', 'Account');
  try {
    if (!provider) {
      if (found.size && !found.has(providerSelect.value)) throw new Error(t('사용할 지갑을 먼저 선택해 주세요.', 'Choose a wallet first.'));
      const selected = found.get(providerSelect.value) || window.ethereum;
      provider = selected;
      if (selected?.request) {
        selected.on?.('accountsChanged', (accounts) => { if (selected === provider) updateWallet(accounts).catch(showError); });
        selected.on?.('chainChanged', (id) => { if (selected === provider) { selectedChain = id; paint(); } });
      }
    }
    if (!provider?.request) throw new Error(t('MetaMask 등 브라우저 지갑이 설치된 브라우저에서 이 주소를 열어 주세요.', 'Open this page in a browser with a wallet such as MetaMask.'));
    const accounts = await requestAccounts();
    await refresh();
    stage = t('메인넷 전환', 'Network switch');
    await switchToMainnet();
    await updateWallet(accounts);
    if (!walletAccount) throw new Error(t('지갑에서 배포 계정을 선택해 주세요.', 'Choose the deploying account in your wallet.'));
  } catch (e) { showError(e, stage); }
  finally { busy = false; paint(); }
});

async function deploy(step) {
  if (busy || !address) return;
  busy = true;
  walletError = null;
  paint();
  let id;
  try {
    await switchToMainnet();
    const from = address;
    const accounts = await provider.request({ method: 'eth_accounts' });
    const permitted = accounts?.find((account) => account.toLowerCase() === from);
    if (!permitted) throw Object.assign(new Error(t('지갑에서 현재 배포 계정을 확인해 주세요.', 'Check the deploying account in your wallet.')), { code: 4100 });
    walletAccount = permitted;
    const ready = await api('prepare', { address: from, step });
    id = ready.id;
    const tx = ready.transaction;
    if (tx.from !== from || tx.value !== '0x0' || tx.to !== undefined || address !== from || await provider.request({ method: 'eth_chainId' }) !== chainId) {
      throw new Error(t('메인넷 또는 배포 지갑이 바뀌었어요. 연결을 확인해 주세요.', 'The network or the deploying wallet changed. Check the connection.'));
    }
    prepared = ready;
    await refresh();
  } catch (e) {
    if (id && !prepared) await api('cancel', { id }).catch(() => {});
    showError(e, t('배포 준비', 'Preparing'));
  } finally { busy = false; paint(); }
}

byId('sign').addEventListener('click', async () => {
  if (!prepared || busy || !provider || !walletAccount || selectedChain !== chainId || prepared.transaction.from !== address) return;
  const { id, transaction } = prepared;
  busy = true;
  walletError = null;
  paint();
  progress.textContent = t('지갑에 요청을 보냈어요. 브라우저 상단의 지갑 확장 아이콘에서 배포 거래를 확인하세요.',
    'Request sent. Confirm the deployment in the wallet extension at the top of the browser.');
  try {
    const hash = await provider.request({ method: 'eth_sendTransaction', params: [{ ...transaction, from: walletAccount }] });
    if (!hexHash.test(hash)) throw new Error(t('지갑의 거래 상세에서 해시를 확인해 주세요.', 'Find the transaction hash in the wallet activity.'));
    prepared = null;
    try { await api('record', { id, hash }); }
    catch (e) { byId('hash').value = hash; byId('recover').closest('details').open = true; throw e; }
    await refresh();
  } catch (e) {
    const code = codeOf(e);
    if (code === 4001) {
      await api('cancel', { id }).catch(() => {});
      prepared = null;
    }
    await refresh().catch(() => {});
    showError(e, t('지갑 서명', 'Wallet signature'));
  } finally { busy = false; paint(); }
});

byId('discard').addEventListener('click', async () => {
  if (!prepared || busy) return;
  busy = true;
  paint();
  try {
    const { resumed } = await api('retry', { id: prepared.id });
    prepared = null;
    walletError = null;
    await refresh();
    if (!resumed) progress.textContent = t('배포 준비를 취소했어요. 사용할 지갑을 다시 선택할 수 있습니다.', 'Cancelled. You can choose a wallet again.');
  } catch (e) { showError(e); }
  finally { busy = false; paint(); }
});

for (const [step, button] of steps) button.addEventListener('click', () => deploy(step));
byId('retry').addEventListener('click', async () => {
  if (!data?.signing || busy) return;
  const { id, step, from } = data.signing;
  busy = true;
  walletError = null;
  paint();
  let reopen = false;
  try {
    const { resumed } = await api('retry', { id });
    await refresh();
    reopen = !resumed && address === from;
    if (!resumed && !reopen) progress.textContent = t('같은 지갑을 연결한 뒤 배포 서명을 다시 열어 주세요.', 'Connect the same wallet, then open the deployment signature again.');
  } catch (e) { showError(e); }
  finally { busy = false; paint(); }
  if (reopen) await deploy(step);
});
recovered.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!data?.signing || busy) return;
  try {
    await api('record', { id: data.signing.id, hash: byId('hash').value.trim() });
    await refresh();
  } catch (e) { showError(e); }
});

await refresh().catch((e) => { progress.textContent = e.message; });
setInterval(() => {
  if (busy) return;
  refresh().catch((e) => { progress.textContent = e.message; });
}, 4000);
