// Takaki's face on the demo page. The agent starts a reply with one face tag ([happy], [explaining] …), like the
// lounge's voice characters do; the page shows that expression and hides the tag.

/** Expressions the page has art for (site/public/img/takaki/<name>.webp). */
export const FACES = Object.freeze([
  'idle', 'blink', 'hello', 'happy', 'laughing', 'explaining', 'thinking', 'question', 'surprised', 'empathy',
  'agree', 'encourage', 'apology', 'confused', 'understood', 'listening',
]);

// Tags the lounge characters also use, mapped onto the art above
const ALIAS = Object.freeze({ relaxed: 'idle', smile: 'happy', sad: 'empathy', sorry: 'apology', excited: 'happy' });

/** A face tag name → a face with art, or null for anything else (an [ORDER …] tag is never a face). */
export function faceOf(name) {
  const k = String(name ?? '').toLowerCase();
  return FACES.includes(k) ? k : (ALIAS[k] ?? null);
}

/**
 * → { face, text }: face = the last face tag in the reply (or null); text = the reply without face tags and without a
 * tag still being typed at the end of a streaming reply ("[expl"). Other bracketed text stays.
 */
export function readFace(reply) {
  let face = null;
  const text = String(reply ?? '')
    .replace(/\[([a-z_]{2,16})\]\s*/gi, (whole, name) => {
      const f = faceOf(name);
      if (!f) return whole;
      face = f;
      return '';
    })
    .replace(/\s*\[[a-z_]{0,16}$/i, '');
  return { face, text: text.replace(/\s{2,}/g, ' ').trim() };
}
