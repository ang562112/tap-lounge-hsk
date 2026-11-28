// HSK 주문 카드 장부(2026-11-28 검수). 에이전트 지갑은 "음성 런타임이 만든 카드"만 실행한다 — 화면이나 다른 곳이 지어낸 카드는 받지 않는다.
// 카드마다 한 번만 꺼낼 수 있다(take). 바로 보내도 되는 카드(auto: 이름·수량을 분명히 말한 주문)와, 한 번 확인이 필요한 카드가 있다:
// 확인 = 캐릭터의 되물음에 "응"(runtime 이 confirm) 또는 화면의 [에이전트로 보내기] 버튼(clicked).
export function createHskCards({ now = Date.now } = {}) {
  const cards = new Map();
  const sweep = () => {
    const t = now();
    for (const [id, c] of cards) if (c.expiresAt + 5_000 < t) cards.delete(id);
  };
  return {
    issue(card) {
      sweep();
      if (!card || !/^0x[0-9a-f]{64}$/i.test(card.id || '')) return false;
      cards.set(card.id, { id: card.id, side: card.side, amount: card.amount, expiresAt: card.expiresAt, auto: card.auto === true, confirmed: false });
      return true;
    },
    confirm(id) {
      const c = cards.get(id);
      if (c) c.confirmed = true;
      return !!c;
    },
    drop: (id) => cards.delete(id),
    /** → { card } 또는 { error: 'unknown' | 'expired' | 'unconfirmed' } */
    take(id, { clicked = false } = {}) {
      sweep();
      const c = cards.get(id);
      if (!c) return { error: 'unknown' };
      if (c.expiresAt <= now()) {
        cards.delete(id);
        return { error: 'expired' };
      }
      if (!c.auto && !c.confirmed && !clicked) return { error: 'unconfirmed' };
      cards.delete(id);
      return { card: c };
    },
    size: () => cards.size,
  };
}
