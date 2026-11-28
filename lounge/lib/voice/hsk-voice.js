// HSK 테스트넷(HashKey Chain 테스트넷) 온체인 주문을 캐릭터가 처음부터 끝까지 안내하게 하는 말 묶음 — 2026-11-24.
// 전에는 주문 카드를 만들 때 한 문장만 정해져 있었고(lib/voice/runtime.js hsk_order), 지갑에서 서명·확정·보류·거절이 일어나도
// 캐릭터는 아무 말도 하지 않아서 "지갑 패널"과 "캐릭터"가 따로 노는 두 제품처럼 보였다.
// 여기에는 세 가지가 있다(전부 순수 함수 — 네트워크·모델·지갑을 부르지 않는다):
//   hskIntent(text)       받아쓴 말이 HSK 테스트넷 얘기인지, 맞으면 주문·상태·전략 승인/추천·설명·도움말 가운데 무엇인지
//   hskLine(id, event)    흐름의 각 단계(카드 준비 → 서명 대기 → 블록 대기 → 확정/보류/차단/실패/거절 …)에서 캐릭터가 할 한마디
//   suggestTarget(...)    목표 WHSK 비중 추천(이유를 한 문장으로 말할 수 있는 단순한 규칙)
// 전부 테스트넷·모의 돈이다. 말에는 늘 "테스트넷"이나 "모의"를 넣고, 확정(confirmed) 전에는 끝났다고 말하지 않으며, 거래 해시는 읽지 않는다.
// 사건(event)은 화면(지갑 패널)에서 올 수 있으므로 글자 값은 그대로 읽지 않는다 — 방향·판정 번호·숫자만 쓰고, 이유 글은 다듬어서 쓴다.

// lib/hsk-testnet.js prepare() 가 승인 거래에 넣는 한도(1회 5 USDT)와 지갑 패널이 보여 주는 누적 한도(20 USDT).
// 서버 state()가 누적 한도를 내려 주지 않아서 여기 둔다 — 한도를 바꾸면 이 값도 같이 바꾸거나 사건에 cap·total 을 넣어 준다.
export const HSK_CAPS = Object.freeze({ order: 5, total: 20 });

// ---------- 1. 말 → 의도 ----------
// (1) 옛 문법(lib/voice/hsk-intent.js)을 그대로 먼저 본다: 지금까지 주문으로 읽히던 말은 한 글자도 다르지 않게 같은 주문이 된다.
//     새 규칙을 아무리 고쳐도 이 약속이 깨지지 않게 하려고 합치지 않고 따로 둔다.
const OLD_NETWORK = /(?:\b(?:whsk|hsk)\b|더블유\s*에이치\s*에스\s*케이|에이치\s*에스\s*케이|해시\s*키)\s*(?:체인\s*)?테스트\s*넷(?:에서|으로|에)?/i;
const OLD_NUM = { 일: 1, 한: 1, 이: 2, 두: 2, 삼: 3, 세: 3, 사: 4, 네: 4, 오: 5, 다섯: 5, 육: 6, 여섯: 6 };
const OLD_AMOUNT = `(\\d{1,3}(?:\\.\\d{1,6})?|${Object.keys(OLD_NUM).join('|')})\\s*(?:USDT|유\\s*에스\\s*디\\s*티|테더)`;
const OLD_SIDE = '(매수|매도|사|팔아|buy|sell)';
const OLD_TAIL = '(?:\\s*(?:주문|해|줘|주세요|줄래|해\\s*줘|해\\s*주세요))*';
const OLD_AMOUNT_FIRST = new RegExp(`^${OLD_AMOUNT}\\s*(?:상당\\s*)?${OLD_SIDE}${OLD_TAIL}$`, 'i');
const OLD_SIDE_FIRST = new RegExp(`^${OLD_SIDE}\\s*(?:주문\\s*)?${OLD_AMOUNT}${OLD_TAIL}$`, 'i');
function oldOrder(text) {
  const net = text.match(OLD_NETWORK);
  if (!net || !/매수|매도|사\s*줘|팔아|주문|\bbuy\b|\bsell\b/i.test(text)) return null;
  const prefix = text.slice(0, net.index).trim();
  if (prefix && !/^(?:(?:헬시|트윈테일|포포)(?:아|야)?[ ,]*)$/.test(prefix)) return null;
  const body = text.slice(net.index + net[0].length)
    .replace(/^[\s,]*(?:(?:whsk|더블유\s*에이치\s*에스\s*케이)(?:를|을)?\s*)?/i, '')
    .replace(/[.!。]+$/, '').trim();
  const first = OLD_AMOUNT_FIRST.exec(body);
  const second = first ? null : OLD_SIDE_FIRST.exec(body);
  if (!first && !second) return null;
  const [, a, b] = first || second;
  const token = first ? a : b;
  const amount = OLD_NUM[token] ?? Number(token);
  if (amount < 0.01 || amount > 100) return null;
  return { kind: 'hsk_order', side: /매수|^사$|buy/.test((first ? b : a).toLowerCase()) ? 'buy' : 'sell', amount };
}

// (2) 새 규칙: 낱말 순서를 묻지 않고 "어느 네트워크 얘기인가 → 무엇을 해 달라는가"를 따로 본다.
// 네트워크 이름. 받아쓰기가 "H S K"·"해쉬키"로 쓰기도 한다
const NAME = /(?<![a-z])w?h[\s.]*s[\s.]*k(?![a-z])|hash\s*key|해[시쉬]\s*키|(?:더블유\s*)?에이치\s*에스\s*케이/i;
const TESTNET = /테스트\s*넷|test[\s-]*net/i;
const CHAIN = /체인|chain/i;
// 이름 없이 "온체인"·"체인에"만 말했을 때는 이 기능에만 있는 낱말이 붙어 있어야 한다("온체인 지표 어때"·"블록체인에 기록되는 게 뭐야"는 시장·상식 얘기다)
const WEAK_ANCHOR = /온\s*체인\s*(?:에\s*|에서\s*|으로\s*)?(?:주문|기록|전략|잔고|잔액|사용량|한도)|on[\s-]?chain\s*(?:orders?|records?|strategy|policy|balance|usage)|(?<!블록)체인\s*(?:에|위에)\s*(?:기록|남|올라|올려|저장|적)/i;
// 실제 돈·메인넷 얘기는 이 기능이 받지 않는다
const MAINNET = /메인\s*넷|main[\s-]*net|실거래|(?:진짜|실제)\s*돈|real\s*money/i;
// "테스트넷 말고 연습 계좌로 …"는 여기 말고 다른 데서 하라는 말이다
const ELSEWHERE = /(?:테스트\s*넷|온\s*체인)\s*(?:이|은|는)?\s*(?:말고|아니고|아니라|빼고)/;
// 다른 종목을 말했는데 HSK 이름이 없으면 HSK 얘기가 아니다("이더리움 테스트넷에서 …", "비트 온체인 잔고")
const OTHER_COIN = /(?<![가-힣])비트|(?<![가-힣])이더|솔라나|리플|도지|하이프|페페|(?<![a-z])(?:btc|eth|sol|xrp|doge|hype|pepe|bnb)(?![a-z])/i;

// 수량: "3 USDT" · "2테더어치" · "삼 테더" · "두 테더" · "테더 5개". 숫자 낱말은 단위 바로 앞에 있을 때만 수로 읽는다('사'는 "사 줘"의 사이기도 하다)
const SINO = '[일이삼사오육칠팔구]?십[일이삼사오육칠팔구]?|백|[일이삼사오육칠팔구]';
const NUM_WORD = `(?:${SINO}|하나|둘|셋|넷|다섯|여섯|일곱|여덟|아홉|열|한|두|세|네)`;
const EN_WORD = '(?:one|two|three|four|five|six|seven|eight|nine|ten)';
const UNIT = '(?:usdt|usd(?![a-z])|tether|dollars?|유\\s*에스\\s*디\\s*티|테더|달러)';
// 낱말 앞이 한글이면 수가 아니다("내일 테더"의 '일'). 숫자 앞의 쉼표·점은 더 큰 수의 꼬리다("1,000 USDT"의 000)
const AMOUNT_BEFORE = new RegExp(`(?:(?<![\\d.,])(\\d+(?:\\.\\d+)?)|(?<![가-힣])(${NUM_WORD})|(?<![a-z])(${EN_WORD}))\\s*${UNIT}`, 'gi');
const AMOUNT_AFTER = new RegExp(`${UNIT}\\s*(?:을|를|로)?\\s*(?:(\\d+(?:\\.\\d+)?)|(${NUM_WORD}))\\s*개`, 'gi');
const DIGIT = { 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };
const NATIVE = { 하나: 1, 한: 1, 둘: 2, 두: 2, 셋: 3, 세: 3, 넷: 4, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9, 열: 10 };
const ENGLISH = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
// "삼" → 3, "이십오" → 25, "백" → 100, "다섯" → 5. 읽지 못하면 NaN
function wordNumber(word) {
  const w = String(word).toLowerCase();
  if (w in NATIVE) return NATIVE[w];
  if (w in ENGLISH) return ENGLISH[w];
  if (w === '백') return 100;
  const m = /^(?:([일이삼사오육칠팔구])?(십))?([일이삼사오육칠팔구])?$/.exec(w);
  if (!m || (!m[2] && !m[3])) return NaN;
  return (m[2] ? (DIGIT[m[1]] ?? 1) * 10 : 0) + (m[3] ? DIGIT[m[3]] : 0);
}
// → { values: 말한 수량들(같은 값은 한 번), rest: 수량 자리를 '#'로 가린 글 }. 받을 수 없는 수(범위 밖·소수 7자리)는 NaN
// 11-28 받아쓰기가 소수를 한글로 적는다("영점오 테더", "일점오 테더"), "반 테더"도 있다 — 단위 바로 앞일 때만 숫자로 바꾼다
const KO_DIGIT = { 영: 0, 공: 0, 일: 1, 이: 2, 삼: 3, 사: 4, 오: 5, 육: 6, 칠: 7, 팔: 8, 구: 9 };
const KO_DECIMAL = new RegExp(`(?<![가-힣])([영공일이삼사오육칠팔구])\\s*점\\s*([영공일이삼사오육칠팔구]{1,6})(?=\\s*${UNIT})`, 'gi');
const KO_HALF = new RegExp(`(?<![가-힣])반\\s*(?=${UNIT})`, 'gi');
function koNumbers(t) {
  return t
    .replace(KO_DECIMAL, (_, a, b) => `${KO_DIGIT[a]}.${[...b].map((c) => KO_DIGIT[c]).join('')} `)
    .replace(KO_HALF, '0.5 ');
}
function amountsOf(t) {
  t = koNumbers(t);
  const values = new Set();
  const take = (digits, word) => {
    const ok = digits ? /^\d+(?:\.\d{1,6})?$/.test(digits) : true; // 지갑 카드가 소수 6자리까지만 받는다(lib/hsk-testnet.js prepare)
    const n = digits ? Number(digits) : wordNumber(word);
    values.add(ok && n >= 0.01 && n <= 100 ? n : NaN);
    return ' # ';
  };
  const rest = t
    .replace(AMOUNT_BEFORE, (_, d, ko, en) => take(d, ko || en))
    .replace(AMOUNT_AFTER, (_, d, ko) => take(d, ko));
  return { values: [...values], rest };
}

// 방향. '사'·'팔'은 다른 낱말 속에 흔해서("사용량"·"회사") 시키는 말꼬리가 붙었을 때만 본다. "매수세"는 시장 얘기다
const BUY = /매수(?!세)|구매|(?<![가-힣])사(?=\s*(?:줘|주세요|주라|줄래|주실래|줄\s*수|자(?![가-힣])|$))|(?<![가-힣])(?:살래|살게|사고\s*싶|살\s*거(?:야|예요|에요))|(?<![a-z])(?:buy|purchase)(?![a-z])/i;
const SELL = /매도(?!세)|판매|처분|(?<![가-힣])팔아|(?<![가-힣])팔(?=\s*(?:자(?![가-힣])|래|게|고\s*싶|거(?:야|예요|에요)))|(?<![a-z])sell(?![a-z])/i;
const ORDER_WORD = /주문|카드|(?<![a-z])(?:orders?|card)(?![a-z])/i;
// 11-28 사용자 "카드 띄우거나 매수하는 기능이 없네": 방향만 말하고 수량을 빼면 1 테더로 카드를 만든다(바꾸려면 다시 말하면 된다)
export const HSK_DEFAULT_AMOUNT = 1;
const TRIED_COUNT = new RegExp(`(?<![가-힣])${NUM_WORD}\\s*개`);
const triedAmount = (t) => /\d/.test(t) || new RegExp(UNIT, 'i').test(t) || TRIED_COUNT.test(t);
// 하지 말라는 말 · 할지 묻는 말 · 이미 한 일 얘기는 주문이 아니다(연습 계좌 규칙과 같다: "살까?"는 주문이 아니다)
const NEGATED = /지\s*(?:마|말)|말고|말아|(?<![가-힣])안\s*(?:해|할|함|살|사|팔)|취소|그만|(?<![a-z])(?:don'?t|do not|never|cancel|stop|not)(?![a-z])/i;
const ASKING = /할까|살까|팔까|될까|볼까|해도\s*(?:돼|되|괜찮)|(?:매수|매도|구매|판매)\s*하면|사면|팔면|어떨까|어때|좋을까|(?<![a-z])(?:should i|shall i|can i|what if)(?![a-z])/i;
// "매수해 줄래?"는 묻는 꼴이어도 부탁이다
const REQUEST = /(?:줄래|주실래|주겠어|줄\s*수\s*있(?:어|니|을까)|(?<![a-z])(?:can|could|would|will) you\b.*|please)\s*\?$/i;
const PAST = /(?:매수|매도|구매|판매|주문)\s*(?:했|됐|완료|[한된]\s*(?:거|것|건|게|내역|기록|뒤|다음|후))|(?<![가-힣])샀|팔았|(?<![a-z])(?:bought|sold)(?![a-z])/i;

// 전략(목표 비중) 승인·변경·추천
const POLICY_NOUN = /전략|비중|(?<![a-z])(?:policy|strategy|target|weight|allocation)(?![a-z])/i;
const POLICY_SET = /승인\s*(?:해|할게|할래|하자|하고|부탁)|바꿔|바꾸자|바꿀래|변경\s*해|설정\s*해|맞춰|정해\s*줘|잡아\s*줘|올려|내려|낮춰|높여|수정\s*해|(?<![a-z])(?:approve|set|change|update|make)(?![a-z])/i;
const POLICY_ASK = /추천|골라|정해\s*줘|(?:얼마|몇\s*(?:퍼센트|프로|%)|어느\s*정도)\s*(?:가|로|나|쯤|이)?\s*(?:좋|적당|괜찮|할까|하면|해야)|(?<![a-z])(?:recommend|suggest)(?![a-z])|what.*(?:target|weight).*(?:should|good|best)/i;
// 숫자 바로 뒤의 "퍼"·"프로"는 퍼센트다("40프로로 바꿔 줘"). "프로그램"·"프로젝트"만 뺀다
const PCT_UNIT = '(?:%|퍼센트|퍼|프로(?!그램|젝트|필|토)|percent)';
const PCT = new RegExp(`(?:(?<![\\d.])(\\d{1,3}(?:\\.\\d+)?)|(?<![가-힣])(${SINO}))\\s*${PCT_UNIT}(\\s*(?:으로|로|to\\b))?`, 'gi');
// 단위 없이 "비중 30으로", "40으로 맞춰 줘"
const PCT_BARE = /(?:전략|비중)\s*(?:을|를|은|는)?\s*(\d{1,3})\s*(?:으로|로)(?![가-힣])|(?<![\d.])(\d{1,3})\s*(?:으로|로)\s*(?:승인|바꿔|맞춰|설정|변경|올려|내려|낮춰|높여|잡아)/g;
function policyOf(t, { side }) {
  if (!POLICY_NOUN.test(t) || NEGATED.test(t)) return null;
  const said = [];
  for (const m of t.matchAll(PCT)) said.push({ n: m[1] ? Number(m[1]) : wordNumber(m[2]), toward: !!m[3] });
  for (const m of t.matchAll(PCT_BARE)) said.push({ n: Number(m[1] ?? m[2]), toward: true });
  const set = POLICY_SET.test(t);
  if (!said.length) return set || POLICY_ASK.test(t) ? { kind: 'hsk_policy', target: null } : null;
  // 바꾸라는 말 없이 숫자만 있으면: 지금 값을 묻는 말("40퍼센트야?")이나 주문 조건("50퍼센트 될 때까지 매수")일 수 있다
  if (!set && (side || /\?\s*$|맞아|맞지|인가|이야\s*$|야\s*$/.test(t))) return null;
  // "30퍼센트에서 40퍼센트로": 도착 값만. 그래도 둘 이상이면 정하지 않는다(추천으로 넘긴다)
  const pick = (list) => [...new Set(list.map((x) => x.n))];
  let nums = pick(said);
  if (nums.length > 1) nums = pick(said.filter((x) => x.toward));
  const n = nums.length === 1 ? nums[0] : NaN;
  // 승인 거래는 5~95의 정수만 받는다(lib/hsk-testnet.js prepare). 그 밖의 값을 슬쩍 고쳐 쓰지 않는다
  return { kind: 'hsk_policy', target: Number.isInteger(n) && n >= 5 && n <= 95 ? n : null };
}

// 지금 값을 묻는 말: "전략 어떻게 돼 있어", "한도 얼마야", "잔고 얼마 남았어"
const STATE_ASK = /(?:전략|비중|한도|잔고|잔액|사용량|가스비?)\s*(?:은|는|이|가|을|를)?\s*(?:지금\s*)?(?:뭐(?!\s*하는)|어떻게\s*(?:돼|되어|됐)|얼마|몇)/;
const STATUS = /상태|현황|잔고|잔액|사용량|한도|가스|얼마나?\s*(?:썼|남)|남았|어떻게\s*(?:돼|되어)\s*있|어떻게\s*됐|승인\s*(?:됐|돼|되어|된|했|여부)|내역|결과|확인해|(?:기록|주문)\s*(?:을|를|도)?\s*(?:보여|알려)|(?<![a-z])(?:status|state|balance|usage|remaining)(?![a-z])/i;
const EXPLAIN = /뭐\s*(?:야|예요|에요|지|냐|니|임)|뭔데|뭔지|뭐\s*하는|뭘\s*하는|무엇|무슨\s*(?:기능|뜻|말|소리)|(?<![가-힣])왜(?!냐)|어떻게\s*(?:하|해|쓰|써|주문|되는|동작|작동|돌아가)|하면\s*어떻게|설명|소개|에\s*대해|(?<![a-z])(?:what(?:'s| is| does)|how (?:do|does|to|can)|why|explain|tell me about)(?![a-z])/i;

// 받아쓴 말 → null(HSK 테스트넷 얘기가 아니다) | { kind: 'hsk_order', side, amount } | { kind: 'hsk_status' }
//   | { kind: 'hsk_policy', target: 5~95 정수 | null(추천해 달라) } | { kind: 'hsk_explain' } | { kind: 'hsk_help' }
// weak: 이름 없이 "온체인 …"·"체인에 …"만 말한 것도 받을지(기본 받음). 런타임은 지갑 패널이 연결돼 있거나 방금 HSK 얘기를 하던 중일 때만 켠다 —
// 안 그러면 "온체인 전략 추천해 줘"·"온체인 잔고 얼마야" 같은 일반 질문이 테스트넷 안내로 빠진다(2026-11-24 검수)
// unnamed: HSK 지갑이 연결돼 있거나 방금 HSK 얘기를 하던 중이라 이름 없는 "1 테더 매수해 줘"도 테스트넷 주문으로 볼 때(런타임이 켠다)
export function hskIntent(text, { weak = true, unnamed = false } = {}) {
  if (typeof text !== 'string') return null;
  const old = oldOrder(text);
  if (old) return old;
  const t = text.normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”"`「」『』]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[\s.!。~…,]+$/, '');
  if (!t || t.length > 200) return null;
  const named = NAME.test(t);
  const testnet = TESTNET.test(t);
  // 주문까지 받는 것은 네트워크를 분명히 말했을 때만: "테스트넷"(이 라운지의 테스트넷은 HSK 하나다) 또는 이름 + 체인
  const strong = testnet || (named && CHAIN.test(t));
  // 11-28: "HSK 0.5 테더 매수해 줘"처럼 이름 + 사고팔기만 말해도 테스트넷 주문이다. HSK 는 연습·모의 계좌에서 시세를 못 읽어
  // (거래소 봉·호가가 없다) 그쪽으로 가면 주문이 안 되고 캐릭터가 결과도 모른다 — 시키는 말일 때만 받고, 묻는 말은 대화로 둔다
  if (!strong && named && !(weak && WEAK_ANCHOR.test(t))) return namedOrder(t);
  if (!strong && !named && unnamed && !WEAK_ANCHOR.test(t)) {
    const u = unnamedOrder(t);
    if (u) return u;
    // "잔고 얼마야", "잔액 보여 줘": HSK 지갑이 연결돼 있거나 방금 HSK 얘기를 하던 중이면 테스트넷 잔고(연습·모의 계좌를 말하면 그쪽)
    if (/잔고|잔액|(?<![a-z])balance(?![a-z])/i.test(t) && !/연습|모의|실계좌|포지션|선물|paper|practice/i.test(t) && !OTHER_COIN.test(t) && !NEGATED.test(t)) return { kind: 'hsk_status' };
  }
  if (!strong && !(weak && WEAK_ANCHOR.test(t))) return null;
  if ((MAINNET.test(t) && !testnet) || ELSEWHERE.test(t)) return null;
  const other = OTHER_COIN.test(t);
  if (other && !named) return null;

  const { values, rest } = amountsOf(t);
  const buy = BUY.test(rest), sell = SELL.test(rest);
  const side = buy && sell ? 'both' : buy ? 'buy' : sell ? 'sell' : null;

  const policy = policyOf(t, { side });
  if (policy) return policy;
  if (STATE_ASK.test(t)) return { kind: 'hsk_status' };
  if (EXPLAIN.test(t)) return { kind: 'hsk_explain' };
  // 주문: 방향 하나 · 수량 하나 · 시키는 말. 하나라도 걸리면 카드를 만들지 않고 말하는 법을 알려 준다(hsk_help)
  const asking = ASKING.test(t) || (/\?$/.test(t) && !REQUEST.test(t));
  if (strong && !other && (side === 'buy' || side === 'sell') && values.length <= 1 && !values.some(Number.isNaN)
    && !NEGATED.test(t) && !asking && !PAST.test(t) && !notAnOrder(t) && (values.length || !triedAmount(t) || portionOf(t, side))) {
    if (values.length) return { kind: 'hsk_order', side, amount: values[0] };
    const portion = portionOf(t, side);
    return portion ? { kind: 'hsk_order', side, amount: null, portion } : { kind: 'hsk_order', side, amount: HSK_DEFAULT_AMOUNT, defaulted: true };
  }
  if (STATUS.test(t)) return { kind: 'hsk_status' };
  if (side || values.length || ORDER_WORD.test(rest)) return { kind: 'hsk_help' };
  // "HSK 테스트넷 전략 보여 줘", "테스트넷 목표 비중 40퍼센트야?": 바꾸라는 말이 아니면 지금 값을 읽어 준다("바꾸지 마"는 그냥 대화다)
  if (strong && /전략|비중/.test(t) && !NEGATED.test(t)) return { kind: 'hsk_status' };
  return null;
}

// 이름(HSK·해시키·WHSK)만 있고 "테스트넷"은 없는 말: 사고팔라는 말이면 주문(수량이 없으면 말하는 법), 아니면 이 기능 얘기가 아니다
function namedOrder(t) {
  if ((MAINNET.test(t)) || ELSEWHERE.test(t) || OTHER_COIN.test(t)) return null;
  const { values, rest } = amountsOf(t);
  const buy = BUY.test(rest), sell = SELL.test(rest);
  if (buy === sell) return null; // 방향이 없거나 둘 다
  const asking = ASKING.test(t) || (/\?$/.test(t) && !REQUEST.test(t));
  if (asking || NEGATED.test(t) || PAST.test(t) || notAnOrder(t)) return null;
  if (values.length === 1 && !Number.isNaN(values[0])) return { kind: 'hsk_order', side: buy ? 'buy' : 'sell', amount: values[0] };
  const portion = !values.length ? portionOf(t, buy ? 'buy' : 'sell') : null;
  if (portion) return { kind: 'hsk_order', side: buy ? 'buy' : 'sell', amount: null, portion };
  if (!values.length && !triedAmount(t)) return { kind: 'hsk_order', side: buy ? 'buy' : 'sell', amount: HSK_DEFAULT_AMOUNT, defaulted: true };
  return { kind: 'hsk_help' };
}

// 11-28: HSK 지갑을 연결해 두었거나 방금 HSK 얘기를 하던 중(weak)에는 이름 없이 "1 테더 매수해 줘"·"매수 카드 띄워 줘"도 테스트넷 주문이다.
// 테더 수량이나 '카드'라는 말이 있을 때만 받는다 — "그거 사 줘"(연습 계좌 추천 따라가기)는 건드리지 않는다
// 11-28 사용자 "매도까지 가능하게": 수량 대신 '얼마만큼'을 말한 매매. 금액은 런타임이 지갑 잔고·직전 주문으로 정한다(lib/voice/runtime.js)
//   all  "전부·다·모두·전량 팔아"(매도 = WHSK 전부, 매수 = USDT 전부) · half "절반·반만 팔아"
//   last "방금 산 거·그거·다시 팔아"(매도) · "다시·한 번 더 사"(매수) — 직전 체결 금액. "그거 사 줘"는 연습 계좌 추천 따라가기라 매수에는 안 받는다
const PORTION_ALL = /전부|전량|모두|몽땅|올인|(?<![가-힣])다(?=\s*(?:팔|매도|사|매수|판매|구매))|(?<![a-z])(?:all|everything)(?![a-z])/i;
const PORTION_HALF = /절반|반만|(?<![가-힣])반(?=\s*(?:팔|매도|사|매수))|(?<![a-z])half(?![a-z])/i;
const PORTION_LAST_SELL = /방금|아까|산\s*(?:거|것|만큼)|그거|그것|이거|다시|한\s*번\s*더|(?<![가-힣])또(?![가-힣])/;
const PORTION_LAST_BUY = /다시|한\s*번\s*더|(?<![가-힣])또(?![가-힣])/;
// 11-28 검수: 에이전트 자동 실행에서는 주문으로 읽힌 말이 클릭 없이 나갈 수 있다 — 캐릭터가 하는 말(되울림)·혼잣말·남 얘기는 주문이 아니다
const REPORT = /보낼게|보낼까|보냈|맞으면|됐다|됐어|끝났|완료|준비했|띄워\s*놨|적어\s*(?:뒀|놨)|만들어\s*놨|기록까지|말해\s*줄게|잡았어|(?<![a-z])(?:i'?ll tell you|sending it|say yes|is ready|is done|on record)(?![a-z])/i;
const MUSING = /야\s*(?:하나|할까|되나|돼|겠)|하고\s*있|는\s*중|버렸|신호|더라|(?:한|판|산)대|할\s*듯|것\s*같|모두가|다들|남들|사람들|(?<![a-z])(?:they|everyone|people|all the time)(?![a-z])/i;
const notAnOrder = (t) => REPORT.test(t) || MUSING.test(t);
// 이름 없는 주문은 "주문하는 말로만" 이뤄져야 한다 — 다른 낱말이 하나라도 남으면(다른 종목 · 연습 계좌 · 남 얘기) 받지 않는다
const ORDER_ONLY = new RegExp([
  '#', UNIT,
  '한\\s*번\\s*더', '산\\s*(?:거|것|만큼)', '고\\s*싶어', '할\\s*거(?:야|예요|에요)', '해\\s*주세요', '해\\s*줘', '부탁해',
  '매수', '매도', '판매', '구매', '팔아', '주문', '카드', '띄워', '넣어', '만들어', '보여',
  '전부', '전량', '모두', '몽땅', '올인', '절반', '반만', '방금', '아까', '그거', '그것', '이거', '다시',
  '주세요', '줄래', '주라', '할게', '할래', '하자', '거야', '거예요', '거에요', '어치', '만큼', '으로',
  '타카키', '클로이', '헬시', '포포', '오케이', '그럼', '이제', '좋아', '일단', '그냥', '빨리', '바로', '지금', '그래',
  '(?<![a-z])(?:buy|sell|purchase|please|me|it|now|for|of|worth|some|all|everything|half|again|card|order|a|an|the|put|up|make|show|ok|okay|then|just|and|to|my)(?![a-z])',
  '[사팔살줘해래게자다반또를을로만도치씩좀음어응아야요]',
].join('|'), 'gi');
const orderOnly = (rest) => rest.replace(ORDER_ONLY, '').replace(/[\s.,!?~…'"·\-]+/g, '') === '';
// 분명한 주문 = 이름(HSK·해시키·WHSK)이나 "테스트넷"을 말했고 테더 수량도 말한 것. 에이전트 자동 실행은 이런 말만 바로 보낸다 —
// 방향만 말했거나("매수") 수량을 안 말했거나("HSK 사 줘") '전부·그거'처럼 풀어야 하는 말은 카드를 띄우고 한 번 되묻는다(lib/voice/runtime.js)
export function hskExplicit(text, intent) {
  if (intent?.kind !== 'hsk_order' || intent.defaulted || intent.portion) return false;
  const t = String(text ?? '').normalize('NFKC');
  return NAME.test(t) || TESTNET.test(t);
}
export function portionOf(t, side) {
  if (PORTION_HALF.test(t)) return 'half';
  if (PORTION_ALL.test(t)) return 'all';
  if ((side === 'sell' ? PORTION_LAST_SELL : PORTION_LAST_BUY).test(t)) return 'last';
  return null;
}
const BARE_SIDE = /^(?:(?:음|어|응|그럼|이제|좋아|자|그래|오케이)\s*)*(?:매수|매도|판매|구매|사|팔|살|팔아)(?:\s*(?:해|해\s*줘|해\s*주세요|할게|할래|하자|할\s*거야|줘|주세요|자|래|게|거야|거예요))?$/;
function unnamedOrder(t) {
  if (MAINNET.test(t) || ELSEWHERE.test(t) || OTHER_COIN.test(t)) return null;
  const { values, rest } = amountsOf(t);
  const buy = BUY.test(rest), sell = SELL.test(rest);
  if (buy === sell) return null;
  if (!orderOnly(rest) || notAnOrder(t)) return null;
  const card = /카드|(?<![a-z])card(?![a-z])/i.test(rest);
  // "매수", "음, 살 거야", "팔아 줘"처럼 방향만 짧게 말한 것도(HSK 얘기 중이니까) 1 테더 카드
  const bare = BARE_SIDE.test(t.replace(/[.!~…,]+/g, ' ').replace(/\s+/g, ' ').trim());
  const portion = !values.length ? portionOf(t, buy ? 'buy' : 'sell') : null;
  if (!values.length && !card && !bare && !portion) return null;
  const asking = ASKING.test(t) || (/\?$/.test(t) && !REQUEST.test(t));
  if (asking || NEGATED.test(t) || PAST.test(t)) return null;
  if (values.length === 1 && !Number.isNaN(values[0])) return { kind: 'hsk_order', side: buy ? 'buy' : 'sell', amount: values[0] };
  if (portion) return { kind: 'hsk_order', side: buy ? 'buy' : 'sell', amount: null, portion };
  if (!values.length && !triedAmount(t)) return { kind: 'hsk_order', side: buy ? 'buy' : 'sell', amount: HSK_DEFAULT_AMOUNT, defaulted: true };
  return { kind: 'hsk_help' };
}

// ---------- 2. 사건 → 캐릭터의 한마디 ----------
// 'help'(주문 말이 모자랄 때)와 'expired'(주문 카드 5분이 지났을 때)는 흐름에 실제로 있는 순간이라 함께 둔다.
export const HSK_EVENT_KINDS = Object.freeze([
  'order_ready', 'need_wallet', 'need_policy', 'need_gas', 'signing', 'pending', 'confirmed', 'reverted', 'rejected',
  'wrong_side', 'status', 'policy_suggest', 'policy_ready', 'policy_done', 'explain', 'help', 'expired',
]);

// 컨트랙트 판정 번호(lib/hsk-testnet.js codes): 0·1 체결 / 2·3·4·7 승인한 전략이 보류 / 5·6 한도에 막힘.
// null·빈 글·참거짓은 수로 바꾸면 0(매수 완료)이 되어 버리므로 받지 않는다(전략 승인 영수증의 decision 은 null 이다)
const decisionNumber = (decision) => {
  const d = typeof decision === 'bigint' ? Number(decision) : typeof decision === 'string' && /^\d$/.test(decision) ? Number(decision) : decision;
  return typeof d === 'number' && Number.isInteger(d) ? d : null;
};
export function decisionKind(decision) {
  const d = decisionNumber(decision);
  if (d === 0 || d === 1) return 'done';
  if (d === 2 || d === 3 || d === 4 || d === 7 || d === 8) return 'held'; // 8 = 11-27 v2 가격 검사(HSKSwap·오라클)
  if (d === 5 || d === 6) return 'capped';
  return 'unknown';
}

// 줄 쓰는 법: 감정 태그 하나로 시작 · 한두 문장 · "테스트넷"이나 "모의"를 꼭 넣는다 · 수량은 "3 테더".
// 확정 전 단계(준비·서명·대기)에는 "넣었어·체결·완료·기록됐어" 같은 끝난 말을 쓰지 않는다 — 지갑에서 거절하거나 체인에서 보류될 수 있다.
// 보류(held)는 실패가 아니라 "사용자가 승인한 안전장치가 일했다"로 말한다. 이 기능의 요점이 그것이다.
// p: { what("매수 3 테더"), cap·total·used("5 테더"), goal("40" — 퍼센트 수), reason(다듬은 한 문장) }
const takaki = {
  ko: {
    order_ready: [
      (p) => `[explaining] 오케이, 테스트넷 스왑 ${p.what} 카드 준비했어. 맞으면 지갑에서 승인 눌러 줘.`,
      (p) => `[explaining] 테스트넷 스왑 ${p.what}, 카드로 띄워 놨어. 지갑에서 승인하면 그때 체인으로 나가.`,
    ],
    need_wallet: ['[explaining] 테스트넷 주문은 지갑이 있어야 해. 패널에서 지갑 연결부터 눌러 줘.', '[question] 어, 지갑이 아직 연결 안 됐네? 테스트넷 패널에서 지갑 연결 눌러 줄래?'],
    need_policy: ['[explaining] 테스트넷 전략을 아직 승인 안 했잖아. 목표 비중을 정해서 지갑에서 한 번만 승인해 줘.'],
    need_gas: ['[explaining] 지갑에 테스트넷 가스로 쓸 테스트 HSK가 없네. 패널의 테스트 HSK 받기 버튼을 눌러서 받아 와 줘.'],
    signing: ['[understood] 지갑에 서명 창 떴을 거야. 테스트넷 거래 맞는지 보고 눌러 줘.', '[understood] 이제 네 차례야, 지갑에서 테스트넷 거래에 서명해 줘.'],
    pending: ['[understood] 테스트넷으로 보냈고 지금 블록 확인을 기다리는 중이야. 결과 나오면 바로 말해 줄게.', '[understood] 테스트넷에 올라가는 중이야, 블록에 담기면 바로 알려 줄게.'],
    done: [(p) => `[happy] 됐다! 테스트넷 스왑 ${p.what}, 체인에 기록까지 끝났어.`, (p) => `[happy] 오 대박, 테스트넷 스왑 ${p.what} 완료야! 이번 판단도 체인에 그대로 남았어.`],
    held2: ['[explaining] 지금 비중이 이미 목표 범위 안이라 이번 테스트넷 주문은 보류됐어. 네가 승인한 전략이 굳이 안 움직여도 된다고 지켜 준 거야.'],
    held3: ['[explaining] 직전 한 시간에 급락 기준에 닿아서 테스트넷 매수가 보류됐어. 떨어지는 칼날은 안 잡게 네가 걸어 둔 안전장치가 일한 거지.'],
    held4: ['[explaining] 가격 견적 시간이 지나서 이번 테스트넷 주문은 보류됐어. 낡은 가격으로는 안 움직이는 안전장치거든, 한 번 더 말해 줘.'],
    held7: ['[explaining] 지갑에 있는 토큰보다 큰 주문이라 테스트넷에서 보류됐어. 토큰은 그대로니까 수량을 줄여서 다시 말해 줘.'],
    held8: ['[explaining] HSKSwap 가격이 안전 검사를 통과하지 못해서 이번 테스트넷 주문은 보류됐어. 가격이 이상할 땐 안 움직이게 해 둔 장치야.'],
    capped5: [(p) => `[explaining] 한 번에 ${p.cap}까지만 되는데 그걸 넘어서 테스트넷에서 막혔어. 네가 승인한 한도니까 ${p.cap} 안쪽으로 다시 말해 줘.`],
    capped6: [(p) => `[explaining] 누적 ${p.total} 한도를 넘게 돼서 테스트넷에서 막혔어. 이것도 네가 승인해 둔 안전선이라 여기까지만 되는 거야.`],
    unknown: ['[explaining] 테스트넷 거래는 확인됐는데 결과 코드를 못 읽었어. 패널의 영수증을 한 번 봐 줘.'],
    reverted: ['[apology] 앗, 테스트넷 거래가 체인에서 실패했어. 토큰은 그대로니까 다시 해 보자.'],
    rejected: ['[understood] 오케이, 지갑에서 취소했네. 테스트넷 주문은 안 나갔어.'],
    wrong_side: ['[explaining] 지금 비중에서는 네가 승인한 전략이 반대 방향을 요구해. 그래서 테스트넷으로는 안 보냈어, 방향을 바꿔서 말해 줄래?'],
    status_gas: ['[explaining] 지갑은 연결됐는데 테스트넷 가스로 쓸 테스트 HSK가 없어. 패널의 테스트 HSK 받기 버튼부터 눌러 줘.'],
    status_none: ['[explaining] 테스트넷 전략이 아직 승인 전이야. 목표 비중을 정해서 지갑에서 한 번 승인해 줘.'],
    status_ready: [(p) => `[explaining] 테스트넷 전략은 ${p.goal ? `목표 비중 ${p.goal}퍼센트로 ` : ''}승인돼 있어. 주문은 ${p.used ? `누적 ${p.total} 중에 ${p.used} 썼고, 한 번에 ${p.cap}까지` : `한 번에 ${p.cap}, 누적 ${p.total}까지`} 돼.`],
    status_full: [(p) => `[explaining] 테스트넷 전략은 승인돼 있는데 주문 누적 한도 ${p.total}는 다 썼어. 더 못 내게 막는 것도 네가 승인한 안전장치야.`],
    policy_suggest: [(p) => `[explaining] ${p.reason ? `${p.reason} ` : ''}테스트넷 목표 비중은 ${p.goal}퍼센트를 추천해, 괜찮으면 지갑에서 승인해 줘.`],
    policy_ready: [(p) => `[explaining] 테스트넷 목표 비중 ${p.goal}퍼센트로 승인 칸을 채워 놨어. 맞으면 전략 승인을 누르고 지갑에서 서명해 줘.`],
    policy_done: [(p) => `[happy] 테스트넷 전략 승인 완료! 이제 ${p.goal ? `목표 비중 ${p.goal}퍼센트 ` : '그 '}규칙 안에서만 내가 주문을 준비할게.`],
    explain: ['[explaining] 네가 지갑으로 전략 규칙을 체인에 한 번 승인하면, 나는 그 규칙 안에서만 주문을 준비해. 주문이랑 그때 내려진 판단은 전부 해시키 체인 테스트넷에 기록돼서 누구나 확인할 수 있어.'],
    help: ['[explaining] 테스트넷 주문은 살지 팔지만 말해 줘. 수량을 안 말하면 1 테더로 카드 만들게, 예를 들면 HSK 1 테더 매도해 줘.'],
    expired: ['[apology] 테스트넷 주문 카드 시간이 지나 버렸어. 아직 원하면 다시 말해 줘.'],
  },
  // 영어는 캐릭터 구분 없이 이 줄을 쓴다(영어 연습 모드 — 다른 캐릭터의 영어 말투는 아직 없다)
  en: {
    order_ready: [
      (p) => `[explaining] Okay, a testnet HSKSwap ${p.what} is ready on the card. Approve it in your wallet if it looks right.`,
      (p) => `[explaining] I set up an HSKSwap ${p.what} on the testnet. It only goes out once you approve it in your wallet.`,
    ],
    need_wallet: ['[explaining] Testnet orders need a wallet first. Hit connect wallet on the panel for me.'],
    need_policy: ["[explaining] You haven't approved the testnet strategy yet. Pick a target weight and approve it once in your wallet."],
    need_gas: ['[explaining] Your wallet has no test HSK for gas on the testnet. Tap the get test HSK button on the panel to grab some.'],
    signing: ["[understood] Your wallet should be asking for a signature now. Check that it's the testnet transaction, then sign."],
    pending: ["[understood] It's on its way to the testnet and waiting for a block. I'll tell you the moment the result is in."],
    done: [(p) => `[happy] Done! Your HSKSwap ${p.what} went through on the testnet, and it's recorded on chain.`],
    held2: ["[explaining] Your weight is already inside the target range, so this testnet order was put on hold. That's the strategy you approved doing its job."],
    held3: ["[explaining] The last hour hit the crash threshold, so the testnet buy was put on hold. That's your guard rail keeping you from catching a falling knife."],
    held4: ["[explaining] The price quote had expired, so this testnet order was put on hold. The guard rail won't act on a stale price, so just ask me again."],
    held7: ["[explaining] That order was bigger than what your wallet holds, so the testnet put it on hold. Your tokens didn't move, so try a smaller size."],
    held8: ['[explaining] The HSKSwap price failed the safety check, so this testnet order was put on hold. That guard rail stops trades on a suspicious price.'],
    capped5: [(p) => `[explaining] That's over the ${p.cap} per-order cap you approved, so the testnet blocked it. Ask again with ${p.cap} or less.`],
    capped6: [(p) => `[explaining] That would go past the ${p.total} cumulative cap, so the testnet blocked it. It's the safety line you approved, working as intended.`],
    unknown: ["[explaining] The testnet transaction is confirmed, but I couldn't read the result code. Take a look at the receipt on the panel."],
    reverted: ["[apology] Ah, the testnet transaction failed on chain. Your tokens didn't change, so we can just try again."],
    rejected: ['[understood] Okay, you declined it in the wallet. The testnet order was not sent.'],
    wrong_side: ["[explaining] At your current weight, the strategy you approved only allows the opposite side. I didn't send anything to the testnet, so try the other direction."],
    status_gas: ['[explaining] Your wallet is connected, but it has no test HSK for gas on the testnet. Tap the get test HSK button on the panel first.'],
    status_none: ["[explaining] The testnet strategy isn't approved yet. Pick a target weight and approve it once in your wallet."],
    status_ready: [(p) => `[explaining] Your testnet strategy is approved${p.goal ? ` with a ${p.goal} percent target weight` : ''}. Orders ${p.used ? `have used ${p.used} of ${p.total}, with up to ${p.cap} per order` : `can go up to ${p.cap} each and ${p.total} in total`}.`],
    status_full: [(p) => `[explaining] Your testnet strategy is approved, but the ${p.total} cumulative cap for orders is used up. Blocking more is the guard rail you approved.`],
    policy_suggest: [(p) => `[explaining] ${p.reason ? `${p.reason} ` : ''}I'd set the testnet target weight to ${p.goal} percent, so approve it in your wallet if that works for you.`],
    policy_ready: [(p) => `[explaining] I put ${p.goal} percent in as the testnet target weight. Hit approve strategy and sign it in your wallet.`],
    policy_done: [(p) => `[happy] The testnet strategy is approved on chain! From now on I only prepare orders inside ${p.goal ? `that ${p.goal} percent` : 'that'} rule.`],
    explain: ['[explaining] You approve the strategy rule once on chain from your wallet, and I only prepare orders inside that rule. Every order and its decision is recorded on HashKey Chain testnet, so anyone can check it.'],
    help: ['[explaining] For a testnet order, just tell me buy or sell. If you skip the amount I use 1 USDT, like "sell 1 USDT of HSK".'],
    expired: ["[apology] That testnet order card timed out. Say it again and I'll set up a fresh one."],
  },
};

// 트윈테일: 발랄한 반말. 수량·조건은 평상시 목소리로 또박또박 읽는다(characters.js 말투)
const luna = {
  ko: {
    order_ready: [
      (p) => `[explaining] 응, 테스트넷 스왑 ${p.what}로 카드 만들어 놨어. 지갑에서 승인만 눌러 주면 돼.`,
      (p) => `[explaining] 테스트넷 스왑 ${p.what}, 카드에 적어 뒀어. 내용 맞는지 보고 지갑에서 승인해 줘.`,
    ],
    need_wallet: ['[explaining] 테스트넷 주문을 하려면 지갑이 먼저 필요해. 패널에서 지갑 연결을 눌러 줘.'],
    need_policy: ['[explaining] 주문 전에 테스트넷 전략을 한 번 승인해야 해. 목표 비중을 정하고 지갑에서 승인해 줘.'],
    need_gas: ['[explaining] 테스트넷 수수료로 낼 테스트 HSK가 지갑에 없어. 패널에 있는 테스트 HSK 받기 버튼으로 받아 오면 돼.'],
    signing: ['[understood] 지갑에 서명 창이 떴을 거야. 테스트넷 거래인지 확인하고 눌러 줘.', '[understood] 이제 지갑에서 서명할 차례야. 테스트넷 거래가 맞는지만 보면 돼.'],
    pending: ['[understood] 테스트넷에 보냈어, 지금은 블록에 담기길 기다리는 중이야. 결과가 나오면 바로 알려 줄게.'],
    done: [(p) => `[happy] 됐어! 테스트넷 스왑 ${p.what}, 체인에 잘 기록됐어.`, (p) => `[happy] 테스트넷 스왑 ${p.what} 완료! 이번 판단도 체인에 그대로 남았어.`],
    held2: ['[explaining] 비중이 이미 목표 범위 안에 있어서 이번 테스트넷 주문은 보류됐어. 승인해 둔 전략이 지금은 안 움직여도 된다고 지켜 준 거야.'],
    held3: ['[explaining] 직전 한 시간 급락 기준에 걸려서 테스트넷 매수가 보류됐어. 급하게 떨어질 땐 쉬어 가라고 네가 정해 둔 안전장치야.'],
    held4: ['[explaining] 가격 견적이 오래돼서 이번 테스트넷 주문은 보류됐어. 낡은 가격은 안 쓰는 안전장치니까, 한 번 더 말해 주면 돼.'],
    held7: ['[explaining] 지갑에 있는 것보다 큰 주문이라 테스트넷에서 보류됐어. 토큰은 그대로니까 수량을 줄여서 다시 해 보자.'],
    held8: ['[explaining] HSKSwap 가격이 안전 검사를 통과하지 못해서 이번 테스트넷 주문은 보류됐어. 가격이 이상할 땐 안 움직이게 해 둔 장치야.'],
    capped5: [(p) => `[explaining] 한 번에 ${p.cap}까지만 되는 한도에 걸려서 테스트넷에서 막혔어. ${p.cap} 안쪽으로 다시 말해 줄래?`],
    capped6: [(p) => `[explaining] 누적 ${p.total} 한도를 넘어서 테스트넷에서 막혔어. 승인해 둔 한도가 잘 지켜 주고 있는 거야.`],
    unknown: ['[explaining] 테스트넷 거래는 확인됐는데 결과를 읽지 못했어. 패널의 영수증을 같이 보자.'],
    reverted: ['[apology] 테스트넷 거래가 체인에서 실패했어. 토큰은 그대로니까 걱정 말고 다시 해 보자.'],
    rejected: ['[understood] 응, 지갑에서 취소했구나. 테스트넷 주문은 안 나갔으니까 괜찮아.'],
    wrong_side: ['[explaining] 지금 비중이면 승인한 전략은 반대 방향만 허락해. 테스트넷으로는 안 보냈으니까 방향을 바꿔서 말해 줘.'],
    status_gas: ['[explaining] 지갑은 연결됐는데 테스트넷 수수료로 낼 테스트 HSK가 없어. 패널의 테스트 HSK 받기 버튼부터 눌러 줘.'],
    status_none: ['[explaining] 테스트넷 전략은 아직 승인 전이야. 목표 비중을 정하고 지갑에서 한 번 승인해 줘.'],
    status_ready: [(p) => `[explaining] 테스트넷 전략은 ${p.goal ? `목표 비중 ${p.goal}퍼센트로 ` : ''}승인돼 있어. 주문은 ${p.used ? `누적 ${p.total} 중 ${p.used}를 썼고, 한 번에 ${p.cap}까지` : `한 번에 ${p.cap}, 누적 ${p.total}까지`}야.`],
    status_full: [(p) => `[explaining] 테스트넷 전략은 승인돼 있는데 주문 누적 한도 ${p.total}는 다 썼어. 더 못 내게 막는 것도 승인해 둔 안전장치야.`],
    policy_suggest: [(p) => `[explaining] ${p.reason ? `${p.reason} ` : ''}테스트넷 목표 비중은 ${p.goal}퍼센트가 어떨까 싶어, 좋으면 지갑에서 승인해 줘.`],
    policy_ready: [(p) => `[explaining] 테스트넷 목표 비중을 ${p.goal}퍼센트로 적어 놨어. 전략 승인을 누르고 지갑에서 서명해 주면 돼.`],
    policy_done: [(p) => `[happy] 테스트넷 전략이 체인에 승인됐어! 이제 ${p.goal ? `목표 비중 ${p.goal}퍼센트 ` : '그 '}규칙 안에서만 주문을 도울게.`],
    explain: ['[explaining] 먼저 네가 전략 규칙을 체인에 한 번 승인하고, 나는 그 규칙 안에서만 주문을 준비해. 주문과 그 판단은 하나하나 해시키 체인 테스트넷에 기록돼.'],
    help: ['[explaining] 테스트넷 주문은 살지 팔지만 말해 주면 돼. 수량을 빼면 1 테더로 카드 만들어 줄게, 예를 들면 HSK 1 테더 매수해 줘.'],
    expired: ['[apology] 테스트넷 주문 카드 시간이 지났어. 다시 말해 주면 새로 만들게.'],
  },
};

// 포포: 따뜻하고 한 호흡씩. 자기를 "포포"라고 부른다
const popo = {
  ko: {
    order_ready: [
      (p) => `[explaining] 포포가 테스트넷 스왑 ${p.what} 카드를 준비했어. 지갑에서 승인 눌러 주면 돼!`,
      (p) => `[explaining] 카드 띄웠어, 테스트넷 스왑 ${p.what}야. 천천히 보고 지갑에서 승인해 줘.`,
    ],
    need_wallet: ['[explaining] 앗, 아직 지갑이 안 보여. 테스트넷 패널에서 지갑 연결을 눌러 줘!'],
    need_policy: ['[explaining] 테스트넷 전략 승인이 먼저야. 목표 비중을 고르고 지갑에서 승인하면 포포가 그 안에서만 도울게.'],
    need_gas: ['[explaining] 가스로 쓸 테스트 HSK가 없어서 못 보내. 테스트넷 패널에서 테스트 HSK 받기 버튼을 눌러 줘.'],
    signing: ['[understood] 지갑이 서명을 기다리고 있어. 테스트넷 거래인지 보고 눌러 줘.'],
    pending: ['[understood] 테스트넷으로 날아갔어, 아직 블록 확인을 기다리는 중이야. 포포가 지켜보다가 알려 줄게.'],
    done: [(p) => `[happy] 우와, 됐어! 테스트넷 스왑 ${p.what}, 체인에도 잘 기록됐어.`, (p) => `[happy] 테스트넷 스왑 ${p.what} 완료야! 포포가 체인에 남은 것까지 확인했어.`],
    held2: ['[explaining] 비중이 벌써 목표 범위 안이라서 이번 테스트넷 주문은 보류됐어. 승인해 둔 전략이 지금은 가만히 있어도 된다고 지켜 준 거야.'],
    held3: ['[explaining] 직전 한 시간에 많이 떨어져서 테스트넷 매수가 보류됐어. 급락할 땐 멈추라고 정해 둔 안전장치가 지켜 준 거야.'],
    held4: ['[explaining] 가격 견적이 오래돼서 테스트넷 주문이 보류됐어. 낡은 가격은 안 쓰는 안전장치니까, 다시 말해 주면 포포가 새로 준비할게.'],
    held7: ['[explaining] 지갑에 있는 토큰보다 커서 테스트넷 주문이 보류됐어. 토큰은 안 움직였으니까 수량을 줄여서 다시 해 보자.'],
    held8: ['[explaining] HSKSwap 가격이 안전 검사를 통과하지 못해서 이번 테스트넷 주문은 보류됐어. 가격이 이상할 땐 안 움직이게 해 둔 장치야.'],
    capped5: [(p) => `[explaining] 한 번에 ${p.cap}까지만 되는데 넘어서 테스트넷에서 막혔어. ${p.cap} 안쪽으로 다시 말해 주면 포포가 준비할게.`],
    capped6: [(p) => `[explaining] 누적 ${p.total} 한도를 다 채워서 테스트넷에서 막혔어. 승인해 둔 한도가 지켜 준 거야.`],
    unknown: ['[explaining] 테스트넷 거래는 확인됐는데 포포가 결과를 못 읽었어. 패널의 영수증을 봐 줘.'],
    reverted: ['[apology] 테스트넷 거래가 체인에서 실패했어. 토큰은 하나도 안 변했으니까 괜찮아.'],
    rejected: ['[understood] 지갑에서 취소했구나, 괜찮아. 테스트넷 주문은 안 나갔어.'],
    wrong_side: ['[explaining] 지금 비중에서는 승인한 전략이 반대 방향을 하라고 해. 테스트넷으로는 안 보냈어, 방향을 바꿔서 다시 말해 줘.'],
    status_gas: ['[explaining] 지갑은 연결됐는데 테스트넷 가스로 쓸 테스트 HSK가 없어. 패널의 테스트 HSK 받기 버튼을 먼저 눌러 줘.'],
    status_none: ['[explaining] 테스트넷 전략이 아직 승인 전이야. 목표 비중을 고르고 지갑에서 한 번 승인해 줘.'],
    status_ready: [(p) => `[explaining] 테스트넷 전략은 ${p.goal ? `목표 비중 ${p.goal}퍼센트로 ` : ''}승인돼 있어. 주문은 ${p.used ? `누적 ${p.total} 중에 ${p.used}를 썼고, 한 번에 ${p.cap}까지` : `한 번에 ${p.cap}, 누적 ${p.total}까지`} 할 수 있어.`],
    status_full: [(p) => `[explaining] 테스트넷 전략은 승인돼 있는데 주문 누적 한도 ${p.total}는 다 썼어. 더 못 내게 막는 것도 승인해 둔 안전장치야.`],
    policy_suggest: [(p) => `[explaining] ${p.reason ? `${p.reason} ` : ''}포포는 테스트넷 목표 비중 ${p.goal}퍼센트를 추천해, 괜찮으면 지갑에서 승인해 줘.`],
    policy_ready: [(p) => `[explaining] 포포가 테스트넷 목표 비중을 ${p.goal}퍼센트로 적어 놨어. 전략 승인을 누르고 지갑에서 서명해 줘.`],
    policy_done: [(p) => `[happy] 테스트넷 전략 승인됐어! 포포는 ${p.goal ? `목표 비중 ${p.goal}퍼센트 ` : '그 '}규칙 안에서만 주문을 준비할게.`],
    explain: ['[explaining] 네가 전략 규칙을 체인에 한 번 승인하면, 포포는 그 규칙 안에서만 주문을 준비해. 주문이랑 판단은 전부 해시키 체인 테스트넷에 기록되니까 나중에도 확인할 수 있어.'],
    help: ['[explaining] 테스트넷 주문은 살지 팔지만 말해 주면 포포가 준비할게. 수량을 빼면 1 테더로 해, 예를 들면 HSK 1 테더 매도해 줘.'],
    expired: ['[apology] 테스트넷 주문 카드 시간이 지나 버렸어. 다시 말해 주면 포포가 새로 준비할게.'],
  },
};

// 클로이: 새침하지만 위험은 먼저 챙긴다. 문장을 쉼표로 이어 말하고 "흥"은 쓰지 않는다(characters.js 말투)
const chloe = {
  ko: {
    order_ready: [
      (p) => `[explaining] 테스트넷 스왑 ${p.what}로 카드 띄워 놨어, 맞는지 한 번 보고 지갑에서 승인해.`,
      (p) => `[explaining] 카드는 준비해 뒀거든, 테스트넷 스왑 ${p.what}야. 지갑에서 승인하는 건 네 몫이고.`,
    ],
    need_wallet: ['[explaining] 지갑 연결도 안 하고 테스트넷 주문부터 하려고? 패널에서 지갑 연결 먼저 눌러.'],
    need_policy: ['[explaining] 규칙도 없이 주문부터 낼 순 없거든, 테스트넷 전략을 먼저 승인해. 목표 비중 정하고 지갑에서 한 번이면 돼.'],
    need_gas: ['[explaining] 가스가 없으면 테스트넷에서도 아무것도 못 보내거든. 패널에 테스트 HSK 받기 버튼 있으니까 그거부터 눌러.'],
    signing: ['[understood] 지갑에 서명 창 떴지, 테스트넷 거래인 것만 확인하고 눌러.'],
    pending: ['[understood] 테스트넷으로 보냈으니까 블록에 담길 때까지 잠깐 기다려, 결과는 내가 보고 말해 줄게.'],
    done: [(p) => `[happy] 테스트넷 스왑 ${p.what}, 체인에 기록까지 끝났어. 뭐, 이 정도는 기본이지.`, (p) => `[happy] 테스트넷 스왑 ${p.what} 완료, 판단도 체인에 그대로 남았으니까 확인해 봐도 돼.`],
    held2: ['[explaining] 비중이 이미 목표 범위 안이라 이번 테스트넷 주문은 보류됐어, 네가 승인한 전략이 제 할 일을 한 거지 뭐.'],
    held3: ['[explaining] 직전 한 시간 급락 기준에 걸려서 테스트넷 매수가 보류됐어. 떨어질 때 덥석 못 사게 해 둔 안전장치니까 고마워해도 돼.'],
    held4: ['[explaining] 가격 견적이 오래돼서 테스트넷 주문이 보류됐어, 낡은 가격으로는 안 움직이게 네가 승인한 전략이 막아 준 거지. 한 번 더 말해.'],
    held7: ['[explaining] 지갑에 있는 것보다 큰 주문이라 테스트넷에서 보류됐어. 토큰은 그대로니까 수량 줄여서 다시 말해.'],
    held8: ['[explaining] HSKSwap 가격이 안전 검사를 통과하지 못해서 이번 테스트넷 주문은 보류됐어. 가격이 이상할 땐 안 움직이게 해 둔 장치야.'],
    capped5: [(p) => `[disagree] 한 번에 ${p.cap}까지라고 승인해 놓고 그걸 넘기면 테스트넷에서 막히는 게 당연하지. ${p.cap} 안쪽으로 다시 말해.`],
    capped6: [(p) => `[explaining] 누적 ${p.total} 한도를 넘어서 테스트넷에서 막혔어, 네가 정해 둔 안전선이니까 여기까지인 거지 뭐.`],
    unknown: ['[explaining] 테스트넷 거래는 확인됐는데 결과 코드가 이상하네, 패널의 영수증을 직접 봐.'],
    reverted: ['[apology] 테스트넷 거래가 체인에서 실패했네, 토큰은 그대로니까 걱정할 건 없어. 다시 하고 싶으면 말해.'],
    rejected: ['[understood] 지갑에서 취소했네, 뭐 테스트넷 주문은 안 나갔으니까 상관없어.'],
    wrong_side: ['[disagree] 지금 비중에선 네가 승인한 전략이 반대 방향을 요구하거든. 테스트넷으로는 안 보냈으니까 방향을 바꿔서 말해.'],
    status_gas: ['[explaining] 지갑은 연결됐는데 테스트넷 가스로 쓸 테스트 HSK가 없네, 패널의 테스트 HSK 받기 버튼부터 눌러.'],
    status_none: ['[explaining] 테스트넷 전략은 아직 승인도 안 했잖아, 목표 비중 정하고 지갑에서 한 번 승인해.'],
    status_ready: [(p) => `[explaining] 테스트넷 전략은 ${p.goal ? `목표 비중 ${p.goal}퍼센트로 ` : ''}승인돼 있거든. 주문은 ${p.used ? `누적 ${p.total} 중에 ${p.used} 썼고, 한 번에 ${p.cap}까지` : `한 번에 ${p.cap}, 누적 ${p.total}까지`}니까 그 안에서만 말해.`],
    status_full: [(p) => `[explaining] 테스트넷 전략은 승인돼 있는데 주문 누적 한도 ${p.total}는 다 썼어, 더 못 내는 것도 네가 승인한 안전장치거든.`],
    policy_suggest: [(p) => `[explaining] ${p.reason ? `${p.reason} ` : ''}테스트넷 목표 비중은 ${p.goal}퍼센트면 충분해, 마음에 들면 지갑에서 승인해.`],
    policy_ready: [(p) => `[explaining] 테스트넷 목표 비중은 ${p.goal}퍼센트로 채워 놨어, 전략 승인 누르고 지갑에서 서명하는 건 네가 해.`],
    policy_done: [(p) => `[happy] 테스트넷 전략 승인은 체인에 올라갔어. ${p.goal ? `목표 비중 ${p.goal}퍼센트 ` : '그 '}규칙 밖으로는 나도 주문을 못 내니까 안심해.`],
    explain: ['[explaining] 규칙은 네가 체인에 한 번 승인하는 거고, 나는 그 규칙 안에서만 주문을 준비하거든. 주문이랑 판단은 전부 해시키 체인 테스트넷에 기록되니까 내가 멋대로 할 수는 없어.'],
    help: ['[explaining] 테스트넷 주문은 살지 팔지는 말해야지. 수량 빼면 1 테더로 할 거고, HSK 1 테더 매도해 줘, 이런 식으로.'],
    expired: ['[apology] 테스트넷 주문 카드는 시간이 지나 버렸어, 하고 싶으면 다시 말해.'],
  },
};

export const HSK_LINES = Object.freeze({ takaki, luna, popo, chloe });

// 수 읽기: 없는 값·빈 글·참거짓은 수가 아니다(0으로 읽으면 "가스 없음"·"0 테더"로 잘못 말한다)
const numberOf = (x) => {
  if (x == null || x === '' || typeof x === 'boolean') return null;
  const n = Number(x);
  return Number.isFinite(n) ? n : null;
};
// "3 테더"(영어는 "3 Tether"). 소수는 둘째 자리까지만 읽는다(정확한 숫자는 카드·영수증에 있다)
const tether = (x, lang, { zero = false } = {}) => {
  const n = numberOf(x);
  if (n == null || n < 0 || n > 1e6 || (!zero && n === 0)) return '';
  return `${Number(n.toFixed(n >= 0.01 || n === 0 ? 2 : 6))} ${lang === 'en' ? 'Tether' : '테더'}`;
};
const percent = (x) => {
  const n = numberOf(x);
  return n == null || n < 0 || n > 100 ? '' : String(Number(n.toFixed(1)));
};
// 이유 글(suggestTarget 의 reasonKo·reasonEn)을 한 문장으로 다듬는다: 태그·지문(*웃음*)·기호·해시를 빼고 첫 문장만
function oneSentence(s) {
  if (typeof s !== 'string') return '';
  const flat = s.replace(/\[[^\]]*\]|\*[^*]*\*/g, ' ').replace(/0x[0-9a-f]+/gi, ' ').replace(/[[\]<>*_`#|{}\\]/g, ' ').replace(/\s+/g, ' ').trim();
  const first = (flat.match(/^.*?[.!?。](?=\s|$)/)?.[0] || flat).slice(0, 90).trim().replace(/[.!?。\s]+$/, '');
  return first ? `${first}.` : '';
}

// 사건의 값에서 줄에 넣을 말 조각을 만든다. 방향·판정은 정해진 값만, 수는 수로만 읽는다
function partsOf(event, lang) {
  const en = lang === 'en';
  // 확정된 주문의 방향은 판정 번호가 말해 준다(0 매수 · 1 매도) — 화면이 보낸 side 보다 체인이 맞다
  const decided = event.kind === 'confirmed' ? decisionNumber(event.decision) : null;
  const side = decided === 0 ? 'buy' : decided === 1 ? 'sell' : event.side;
  const amount = tether(event.amount, lang);
  const word = side === 'buy' ? (en ? 'buy' : '매수') : side === 'sell' ? (en ? 'sell' : '매도') : (en ? 'order' : '주문');
  // state()는 전략 승인 전이면 cap 을 0으로 준다 — 그때는 승인하면 걸리는 값으로 읽는다. 말이 안 되는 값도 정해진 한도로
  const limit = (x, d) => { const n = numberOf(x); return n > 0 && n <= 1e6 ? n : d; };
  const total = limit(event.total, HSK_CAPS.total);
  const turnover = numberOf(event.turnover);
  return {
    what: amount ? (en ? `${word} of ${amount}` : `${word} ${amount}`) : word,
    cap: tether(limit(event.cap, HSK_CAPS.order), lang),
    total: tether(total, lang),
    used: turnover == null ? '' : tether(turnover, lang, { zero: true }),
    full: turnover != null && turnover >= total,
    goal: percent(event.target),
    reason: oneSentence(event.reason),
  };
}
// 사건 → 줄 묶음의 칸 이름
function slotOf(event, p) {
  switch (event.kind) {
    case 'confirmed': {
      const k = decisionKind(event.decision);
      return k === 'done' || k === 'unknown' ? k : `${k}${decisionNumber(event.decision)}`;
    }
    case 'status': {
      const gas = numberOf(event.gas);
      if (gas != null && gas <= 0) return 'status_gas'; // 패널과 같은 순서: 가스가 없으면 승인도 주문도 못 보낸다
      if (event.ready !== true) return 'status_none';
      return p.full ? 'status_full' : 'status_ready';
    }
    // 추천·승인 칸에 넣을 숫자가 없으면 지어내지 않고 "목표 비중을 정해서 승인해 줘"로 말한다
    case 'policy_suggest':
    case 'policy_ready':
      return p.goal ? event.kind : 'need_policy';
    default:
      return event.kind;
  }
}

const turns = new Map(); // 같은 말을 연달아 하지 않게 돌아가며(lib/voice/touch.js 와 같은 방식)
// 캐릭터 id · 사건 → 말할 한 줄(감정 태그로 시작). 모르는 사건은 null, 모르는 캐릭터는 타카키, 영어는 타카키 영어
export function hskLine(characterId, event, { lang = 'ko' } = {}) {
  if (!event || typeof event !== 'object' || !HSK_EVENT_KINDS.includes(event.kind)) return null;
  const who = typeof characterId === 'string' && Object.hasOwn(HSK_LINES, characterId) ? characterId : 'takaki';
  const l = lang === 'en' ? 'en' : 'ko';
  const set = l === 'en' ? takaki.en : HSK_LINES[who].ko;
  const p = partsOf(event, l);
  const slot = slotOf(event, p);
  const list = set[slot] || takaki[l][slot];
  if (!list?.length) return null;
  const key = `${who}:${l}:${slot}`;
  const i = turns.get(key) || 0;
  turns.set(key, i + 1);
  const line = list[i % list.length];
  return typeof line === 'function' ? line(p) : line;
}

// ---------- 3. 목표 비중 추천 ----------
// 캐릭터 성격별 평소 기준(WHSK 비중 %): 타카키는 조금 적극적으로, 클로이는 현금을 넉넉히, 트윈테일·포포는 작게.
const TARGET_BASE = Object.freeze({ takaki: 40, luna: 25, popo: 20, chloe: 30 });
// 규칙(전부 5퍼센트 단위, 5~95 안):
//   평소 기준에서 시작 → 지난 한 시간이 크게 빠졌으면(-3% 이하) 5, 더 크게 빠졌으면(-6% 이하) 10 낮춘다(컨트랙트의 급락 보류 기준은 -5%)
//   → 올랐을 때(+3% 이상) 5 올리는 것은 타카키만(다른 캐릭터는 오른다고 따라가지 않는다)
//   → 지금 승인된 값(current)에서 한 번에 15 넘게 옮기지 않는다(추천 한 번에 전략이 뒤집히지 않게).
// 모델을 부르지 않고 이 규칙만 쓴다 — 왜 그 숫자인지 한 문장으로 말할 수 있어야 사용자가 지갑에서 승인할 수 있다.
export function suggestTarget({ current = 30, hourChangeBps = 0, temperament = 'takaki' } = {}) {
  const who = typeof temperament === 'string' && Object.hasOwn(TARGET_BASE, temperament) ? temperament : 'takaki';
  const base = TARGET_BASE[who];
  const move = numberOf(hourChangeBps) ?? 0;
  const lean = move <= -600 ? -10 : move <= -300 ? -5 : move >= 300 && who === 'takaki' ? 5 : 0;
  const want = base + lean;
  const cur = Math.round(Math.min(95, Math.max(5, numberOf(current) ?? 30)));
  // current 가 5의 배수가 아니어도(사용자가 37로 승인했을 수 있다) 15 안쪽의 5의 배수로
  const lo = Math.max(5, Math.ceil((cur - 15) / 5) * 5);
  const hi = Math.min(95, Math.floor((cur + 15) / 5) * 5);
  const target = Math.min(hi, Math.max(lo, want));
  let reasonKo, reasonEn;
  if (target !== want) {
    const up = target > cur;
    reasonKo = `한 번에 크게 옮기지 않는 규칙이라 지금 ${cur}퍼센트에서 ${target}퍼센트까지만 ${up ? '올렸어' : '내렸어'}.`;
    reasonEn = `I don't move it far in one step, so I only went ${up ? 'up' : 'down'} from your current ${cur} percent to ${target} percent.`;
  } else if (lean < 0) {
    reasonKo = `지난 한 시간에 크게 빠져서 평소 ${base}퍼센트에서 ${want}퍼센트로 낮춰 잡았어.`;
    reasonEn = `The last hour dropped hard, so I lowered my usual ${base} percent to ${want} percent.`;
  } else if (lean > 0) {
    reasonKo = `지난 한 시간 흐름이 좋아서 평소 ${base}퍼센트에서 ${want}퍼센트로 조금만 올렸어.`;
    reasonEn = `The last hour looked strong, so I nudged my usual ${base} percent up to ${want} percent.`;
  } else if (move >= 300) {
    reasonKo = `올랐다고 따라가지는 않고 평소 기준인 ${base}퍼센트 그대로 뒀어.`;
    reasonEn = `I don't chase a rally, so I kept my usual ${base} percent.`;
  } else {
    reasonKo = `지난 한 시간이 잔잔해서 평소 기준인 ${base}퍼센트 그대로야.`;
    reasonEn = `The last hour was calm, so I kept my usual ${base} percent.`;
  }
  return { target, reasonKo, reasonEn };
}
