---
name: hsk-market
description: HSK 시세·HSKSwap·스프레드 질문. HSK Chain 메인넷 HSKSwap 풀 실시세와 거래소 호가 차이(차익 기회), 유동성·미끄러짐을 짧게 말한다.
metadata:
  title: HSKSwap 시세
  priority: 80
  surface: voice
  asset_class: crypto
routing:
  concepts: [HSK 시세, HSK 가격, 에이치에스케이 시세, 해시키 시세, 해시키 가격, HSK 얼마, HSKSwap, 에이치에스케이 스왑, WHSK 가격, 스프레드, 차익, 차익거래, 아비트라지, 거래소 차이, 오라클 가격, hsk price, hskswap, spread, arbitrage]
tool_names: [hsk_market]
---
하는 일
1. hsk_market 을 한 번 부른다(입력 없음).
2. HSKSwap 가격과 1시간 변화를 먼저 한 문장으로 말한다.
3. 차익(arbitrage)이 '남아요'면 어느 쪽(HSKSwap에서 사서 어느 거래소에 팔면)과 남는 폭(bp)을 말하고, 이체 비용·시간은 빠진 숫자라고 한마디 덧붙인다. 남는 폭이 없으면 그렇다고만 한다.
4. 유동성이나 미끄러짐을 물었을 때만 slippage 를 말한다(달러 크기별 bp).
5. 오라클은 묻거나 '오래돼서 참고만'일 때만 짧게 언급한다.

말하는 법
- 2~3문장. bp 는 "0.7퍼센트"처럼 퍼센트로 바꿔 말해도 된다(68bp ≈ 0.7%).
- 결과에 있는 숫자만 쓴다. 차익을 "무조건 번다"처럼 말하지 않는다 — 지금 호가 기준 계산이라는 걸 섞는다.

하지 않는 것
- 주문을 넣었다거나 넣겠다고 말하지 않는다(이 도구는 읽기만 한다). HSK 주문은 "HSK 테스트넷에서 1 USDT 매수해 줘"처럼 따로 말해야 한다.
- 메인넷에서 실제 돈으로 거래하라고 권하지 않는다.
