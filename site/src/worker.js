// TAP Lounge × HSK Chain demo site: static pages from ./public, plus one API.
//   POST /api/chat → "Talk to the agent": streams the agent's reply as plain text (src/chat.js)
// Everything else (market reads, orders) runs in the visitor's browser against HSK Chain directly.
import { CEX_VENUES, venueArb } from '../../lounge/lib/hsk-market.js';
import { AI_URL, CHAT_MODEL, LIMITS, buildSystem, countMessage, readMessages, replyStream } from './chat.js';

const MARKET_SECONDS = 30;
const SECURITY = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin' };

function json(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...SECURITY, ...extra } });
}

/** A small JSON value cached at the edge for `seconds`. make() may return null (not cached). */
async function cached(ctx, origin, name, seconds, make) {
  const key = new Request(`${origin}/__cache/${name}`, { method: 'GET' });
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  const value = await make();
  if (value != null) {
    ctx.waitUntil(caches.default.put(key, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${seconds}` } })));
  }
  return value;
}

// HSK mainnet RPCs answer Cloudflare Worker requests with 403, so the HSKSwap numbers come from the visitor's browser
// (it reads the pool directly, src/app.js) and the Worker only adds exchange quotes (Gate, KuCoin, MEXC) and the spread.
async function readVenues() {
  const rows = await Promise.all(CEX_VENUES.map(async (v) => {
    try {
      const r = await fetch(v.url, { signal: AbortSignal.timeout(4_000), headers: { accept: "application/json", "user-agent": "tap-lounge-hsk/1.0" } });
      if (!r.ok) return null;
      const q = v.parse(await r.json());
      return Number.isFinite(q.bid) && Number.isFinite(q.ask) && q.bid > 0 && q.ask > 0 ? { name: v.name, bid: q.bid, ask: q.ask } : null;
    } catch (e) {
      console.warn(`${v.name} quote failed:`, e?.message || String(e));
      return null;
    }
  }));
  const ok = rows.filter(Boolean);
  return ok.length ? ok : null;
}

async function chat(request, env, ctx) {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  // Browsers always send Origin on a POST fetch; a request without it is not the page
  if (origin !== url.origin) return json({ error: 'Not allowed' }, 403);
  if (!env.DGRID_API_KEY || !env.DB) return json({ error: 'The agent is not set up yet. Please check back soon.' }, 503);
  const len = Number(request.headers.get('content-length') || 0);
  if (len > LIMITS.bodyBytes) return json({ error: 'That message is too long.' }, 413);
  let body;
  try {
    const text = await request.text();
    if (text.length > LIMITS.bodyBytes) return json({ error: 'That message is too long.' }, 413);
    body = JSON.parse(text);
  } catch {
    return json({ error: 'That message could not be read.' }, 400);
  }
  const { messages, wallet, market: browserMarket, card, error } = readMessages(body);
  if (error) return json({ error }, 400);

  let quota;
  try {
    quota = await countMessage(env.DB, request.headers.get('cf-connecting-ip') || '', { salt: env.IP_SALT || '' });
  } catch {
    return json({ error: 'The agent is busy right now. Try again in a moment.' }, 503);
  }
  if (!quota.ok) {
    return json({ error: quota.reason === 'visitor'
      ? `You've reached today's ${LIMITS.perVisitor} messages. Come back tomorrow (UTC); the order card and wallet steps still work without chat.`
      : 'The agent has talked to a lot of people today and is resting. Come back tomorrow (UTC).' }, 429);
  }

  const venues = await cached(ctx, url.origin, 'cex-quotes', MARKET_SECONDS, readVenues).catch(() => null);
  const market = browserMarket ? { ...browserMarket, arb: venues ? venueArb({ price: browserMarket.dex.price, impact: browserMarket.impact, venues }) : null } : null;
  const system = buildSystem({ market, wallet, card });
  try {
    const stream = await replyStream({ key: env.DGRID_API_KEY, url: env.AI_URL || AI_URL, model: env.CHAT_MODEL || CHAT_MODEL, system, messages });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-messages-left': String(quota.visitorLeft), ...SECURITY },
    });
  } catch {
    return json({ error: "The agent couldn't answer just now. Try again in a moment." }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/api/chat') {
      if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405, { allow: 'POST' });
      return chat(request, env, ctx);
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
