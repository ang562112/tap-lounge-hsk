// Takaki's wallet: a testnet-only key made in the visitor's browser, so Takaki can run an order with no wallet pop-ups
// (the lounge's agent mode, without a server key). It signs only on HSK testnet (chain 133) and only for the demo's
// own contracts (strategy, executor, WHSK, USDT); the on-chain caps still decide every order. The key stays in this
// browser's localStorage (or only in memory when storage is blocked) and is never sent anywhere.
import { createWalletClient, http } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

export const KEY_SLOT = 'tap-hsk-takaki-key-v1';
export const MODE_SLOT = 'tap-hsk-mode-v1';
/** Same pace limit as the lounge's agent wallet: at most 12 orders in 10 minutes. */
export const ORDER_LIMIT = Object.freeze({ max: 12, windowMs: 10 * 60_000 });

/** localStorage that never throws (private windows, blocked site data): falls back to memory for this visit. */
export function safeStorage(store = globalThis.localStorage) {
  const mem = new Map();
  return {
    get(k) { try { return store?.getItem(k) ?? mem.get(k) ?? null; } catch { return mem.get(k) ?? null; } },
    set(k, v) { mem.set(k, v); try { store?.setItem(k, v); } catch { /* memory only */ } },
    remove(k) { mem.delete(k); try { store?.removeItem(k); } catch { /* memory only */ } },
  };
}

export function createTakakiWallet({ chain, allowed, storage = safeStorage(), rpc, now = Date.now, makeWallet = null }) {
  const allow = new Set(allowed.map((a) => a.toLowerCase()));
  const orders = [];
  let account = null;
  let wallet = null;
  const use = (key) => {
    account = privateKeyToAccount(key);
    wallet = makeWallet ? makeWallet(account) : createWalletClient({ account, chain, transport: http(rpc, { timeout: 15_000, retryCount: 1 }) });
  };
  const saved = storage.get(KEY_SLOT);
  if (/^0x[0-9a-f]{64}$/i.test(saved || '')) { try { use(saved); } catch { storage.remove(KEY_SLOT); } }

  return {
    get address() { return account ? account.address.toLowerCase() : null; },
    /** Makes the key on first use (or reuses the saved one). → address */
    create() {
      if (!account) {
        const key = generatePrivateKey();
        storage.set(KEY_SLOT, key);
        use(key);
      }
      return account.address.toLowerCase();
    },
    forget() {
      storage.remove(KEY_SLOT);
      account = null;
      wallet = null;
      orders.length = 0;
    },
    /** One order is starting. Throws when the pace limit is hit. */
    startOrder() {
      const t = now();
      while (orders.length && t - orders[0] > ORDER_LIMIT.windowMs) orders.shift();
      if (orders.length >= ORDER_LIMIT.max) throw new Error(`Takaki already ran ${ORDER_LIMIT.max} orders in the last 10 minutes. Give it a few minutes.`);
      orders.push(t);
    },
    /** Signs and sends one step of an order. Only to the demo's contracts, only on HSK testnet. → hash */
    async send({ to, data, value = '0x0', gas }) {
      if (!wallet) throw new Error("Takaki's wallet isn't set up on this page.");
      if (!allow.has(String(to).toLowerCase())) throw new Error("Takaki's wallet only sends to the demo's own contracts.");
      return wallet.sendTransaction({ account, chain, to, data, value: BigInt(value), ...(gas ? { gas: BigInt(gas) } : {}) });
    },
  };
}

/** "yes / go / 응 / 보내" to a card Takaki proposed and is waiting on. */
export function sayGo(text) {
  return /^(?:yes|yeah|yep|yup|ok(?:ay)?|sure|go(?: ahead)?|send(?: it)?|do it|run it|응|어|ㅇㅇ|ㅇㅋ|좋아|그래|오케이|고|ㄱ|ㄱㄱ|보내(?: ?줘)?|해(?: ?줘)?|실행(?:해(?: ?줘)?)?)(?=$|[\s!.~,]|[ㅋㅎ])/i.test(String(text ?? '').trim());
}

/** "no / cancel / 아니" to a waiting card. */
export function sayNo(text) {
  return /^(?:no|nope|nah|cancel|stop|don'?t|아니|아냐|ㄴㄴ|취소|하지 ?마|됐어)(?=$|[\s!.~,]|[ㅋㅎ])/i.test(String(text ?? '').trim());
}
