// Text and image similarity primitives used by duplicate detection.

const STOP = new Set('a an the and or but of to in on for with at by from is are was were be been it its this that these those you your we our us as into than then so if not no do does can will just more most very about how what why when which who'.split(' '));

/** Normalize for comparison: lowercase, strip URLs, mentions, hashtags, emoji and punctuation. */
export function normalizeText(s, { stripPhrases = [] } = {}) {
  let t = String(s || '').toLowerCase().normalize('NFKC');
  for (const p of stripPhrases) if (p) t = t.split(String(p).toLowerCase()).join(' ');
  t = t.replace(/https?:\/\/\S+/g, ' ').replace(/\b[\w-]+\.(com|net|org|io|co|in|uk|de|shop|store)\S*/g, ' ')
    .replace(/[@#][\p{L}\p{N}_]+/gu, ' ')
    .replace(/\p{Extended_Pictographic}/gu, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
  return t;
}

export function tokens(s) { return normalizeText(s).split(' ').filter((w) => w && !STOP.has(w)); }

function stem(w) { return w.replace(/(ing|ed|es|s|ly)$/,'').slice(0, 7); }

export function shingles(s, n = 3) {
  const w = normalizeText(s).split(' ').filter(Boolean);
  const out = new Set();
  for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  if (!out.size && w.length) out.add(w.join(' '));
  return out;
}

export function jaccard(a, b) {
  if (!a.size && !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/** Bag-of-stems cosine: catches paraphrases that reorder or lightly reword. */
export function cosine(a, b) {
  const va = new Map(); const vb = new Map();
  for (const w of tokens(a)) va.set(stem(w), (va.get(stem(w)) || 0) + 1);
  for (const w of tokens(b)) vb.set(stem(w), (vb.get(stem(w)) || 0) + 1);
  let dot = 0; let na = 0; let nb = 0;
  for (const [k, v] of va) { na += v * v; if (vb.has(k)) dot += v * vb.get(k); }
  for (const v of vb.values()) nb += v * v;
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function hamming(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== hexB.length) return 64;
  let d = 0;
  for (let i = 0; i < hexA.length; i += 2) {
    let x = parseInt(hexA.slice(i, i + 2), 16) ^ parseInt(hexB.slice(i, i + 2), 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}
