// Built-in writer: deterministic, evidence-grounded copy used when no ANTHROPIC_API_KEY is configured.
// Every factual phrase comes from APPROVED evidence; the writer only adds neutral framing language.
// Variety comes from a seeded choice among several hooks, replies and headlines per post type and angle.
import crypto from 'node:crypto';
import { measure } from '../lib/xtext.js';
import { truncate } from '../lib/util.js';

const seedPick = (arr, seed) => arr[parseInt(crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 8), 16) % arr.length];
const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[.。!]+$/, '').trim();
const lc = (s) => (s && !/^[A-Z0-9]{2,}/.test(s) ? s.charAt(0).toLowerCase() + s.slice(1) : s);
const firstSentence = (s) => clean(String(s || '').split(/(?<=[.!?])\s+/)[0]);
const article = (w) => (/^[aeiou]/i.test(w) ? 'an' : 'a');

export function categoryNoun(item) {
  if (item.kind === 'service') return 'service';
  if (item.kind === 'topic') return 'topic';
  const last = String(item.name).trim().split(/\s+/).pop().toLowerCase().replace(/[^a-z-]/g, '');
  return last && last.length > 2 && !/^\d/.test(last) ? last : 'product';
}

/** Short display name: drop sizes/codes so headlines stay readable ("Tidewater 30L Roll-Top Pack" → "Tidewater Pack"). */
export function shortName(item) {
  const words = String(item.name).split(/\s+/);
  if (words.length <= 3) return item.name;
  const core = words.filter((w) => !/\d/.test(w));
  return core.length >= 2 ? `${core[0]} ${core[core.length - 1]}` : words.slice(0, 3).join(' ');
}

function factsFor(evidence, itemId) {
  const rows = evidence.filter((e) => e.item_id === itemId && e.scope === 'model');
  const low = rows.filter((e) => e.risk === 'low');
  const pool = (low.length ? low : rows).map((e) => ({ id: e.id, text: firstSentence(e.claim) })).filter((f) => f.text.length >= 8 && f.text.length <= 170);
  return pool.length ? pool : rows.map((e) => ({ id: e.id, text: truncate(clean(e.claim), 160) }));
}

function fit(candidates, max = 270) {
  for (const c of candidates) if (c && measure(c).weightedLength <= max) return c;
  return candidates.filter(Boolean).at(-1);
}

function withHashtag(caption, brand, seed) {
  const tags = (brand.prefs.approved_hashtags || []).map((t) => String(t).replace(/^#/, '')).filter(Boolean);
  if (!tags.length || (brand.prefs.max_hashtags ?? 2) < 1) return caption;
  if (parseInt(crypto.createHash('sha1').update(String(seed) + '#').digest('hex').slice(0, 4), 16) % 3 !== 0) return caption; // sparing use
  const tagged = `${caption} #${seedPick(tags, seed)}`;
  return measure(tagged).weightedLength <= 275 ? tagged : caption;
}

const HEADLINES = {
  buyer_question: ['Ask this before you buy', 'The question worth asking', 'Before you choose'],
  selection_consideration: ['Check this first', 'Worth comparing', 'The detail that matters'],
  feature_in_context: [null, 'Up close', 'Built in, not bolted on'],
  use_case: ['Made for days like this', 'Right tool, right day', 'Where it earns its place'],
  behind_the_scenes: ['A closer look', 'How it comes together', 'Behind the build'],
  process: ['How it works', 'Step by step', 'Simple by design'],
  service_explainer: ['What to expect', 'How it works', 'Here to help'],
  case_example: ['From a recent job', 'In the field', 'Real-world use'],
};

const HOOKS = {
  buyer_question: [
    (x) => `Shopping for ${article(x.noun)} ${x.noun} for ${x.audience}? One detail worth asking about: ${x.f1}.`,
    (x) => `Before you pick ${article(x.noun)} ${x.noun}, ask what it does on an ordinary day. On the ${x.name}: ${x.f1}.`,
    (x) => `A question we hear a lot: what actually sets the ${x.name} apart? Short answer: ${x.f1}.`,
  ],
  selection_consideration: [
    (x) => `Comparing options? Check this first: ${x.f1}. The ${x.name} is built around it.`,
    (x) => `Small detail, big difference when you compare ${x.noun}s: ${x.f1}. That's the ${x.name}.`,
    (x) => `If you're choosing ${article(x.noun)} ${x.noun}, look for this: ${x.f1}. You'll find it on the ${x.name}.`,
  ],
  feature_in_context: [
    (x) => `${x.name}, up close: ${x.f1}. Here's why that matters day to day.`,
    (x) => `One thing people notice first on the ${x.name}: ${x.f1}.`,
    (x) => `The ${x.name} in one detail: ${x.f1}.`,
  ],
  use_case: [
    (x) => (x.signal ? `${x.signal}? Days like this are what the ${x.name} is for: ${x.f1}.` : `Where the ${x.name} earns its place: ${x.f1}.`),
    (x) => (x.signal ? `${x.signal} — a good day for the ${x.name}. ${x.F1}.` : `Picture a busy week for ${x.audience}. That's when the ${x.name} helps: ${x.f1}.`),
  ],
  behind_the_scenes: [
    (x) => `A closer look at the ${x.name}: ${x.f1}.`,
    (x) => `What goes into the ${x.name}? Start with this: ${x.f1}.`,
  ],
  process: [
    (x) => `How the ${x.name} works, in one line: ${x.f1}.`,
    (x) => `The ${x.name}, step one: ${x.f1}. Simple on purpose.`,
  ],
  service_explainer: [
    (x) => `What to expect from ${x.name}: ${x.f1}.`,
    (x) => `New to ${x.name}? Here's how it works: ${x.f1}.`,
    (x) => `${x.name}, explained simply: ${x.f1}.`,
  ],
  case_example: [(x) => `From a recent ${x.name} job: ${x.f1}.`],
};

/** Seeded order of options, skipping any whose first words already opened a recent post. */
function freshPick(options, seed, recent, render) {
  const start = parseInt(crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 8), 16) % options.length;
  const ordered = [...options.slice(start), ...options.slice(0, start)];
  const opening = (t) => String(t).toLowerCase().split(/\s+/).slice(0, 3).join(' ');
  const openings = new Set((recent || []).map(opening));
  for (const o of ordered) { const out = render(o); if (out && !openings.has(opening(out))) return out; }
  return render(ordered[0]);
}

const REPLIES = [
  (x) => (x.f2 ? `Also worth knowing: ${x.f2}.` : null),
  (x) => (x.f2 ? `One more detail on the ${x.name}: ${x.f2}.` : null),
  (x) => `What matters most to you when choosing ${article(x.noun)} ${x.noun}? We read every reply.`,
  (x) => (x.f2 ? `Quick extra: ${x.f2}. Questions? Ask below and our team will answer.` : `Questions about the ${x.name}? Ask below and our team will answer.`),
];

function ctaLine(brand, url, seed) {
  if (!url) return '';
  const cta = clean(brand.profile.cta) || seedPick(['See the details', 'Take a closer look', 'Learn more'], seed);
  return seedPick([`${cta}: ${url}`, `${cta} → ${url}`], seed + 'c');
}

function pickImages(assets, kind, n, seed) {
  const pool = assets.filter((a) => a.kind === kind);
  if (!pool.length) return [];
  const start = parseInt(crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 6), 16) % pool.length;
  return [...pool.slice(start), ...pool.slice(0, start)].slice(0, n);
}

/**
 * ctx: { brand, item, partner?, evidence, assets, allowedAngles, signals, destinations, variant, postType, festival?, cycle? }
 * Returns a plan with the same shape as the model planner's structured output.
 */
export function writePlan(ctx) {
  const { brand, item, partner, evidence, assets, allowedAngles = ['feature_in_context'], signals = [], destinations = [], variant = 0, postType = 'single', festival } = ctx;
  const seed = `${brand.id}:${item?.id ?? 'f'}:${partner?.id ?? ''}:${ctx.cycle ?? 0}:${variant}`;
  const base = { concept_rationale: '', differs_from: '', layout_notes: '', video_note: '', context_signal_ids: [], review_flags: [], paired_item_id: 0, eyebrow: '' };

  if (postType === 'festival') {
    const n = festival.name;
    const core = n.replace(/\s*\(.*\)$/, '').replace(/\/.*$/, '').replace(/^(thanksgiving|easter|mother's|father's|valentine's) day$/i, (m, w) => w.charAt(0).toUpperCase() + w.slice(1)).trim();
    const greeting = /eid/i.test(n) ? 'Eid Mubarak' : /christmas/i.test(n) ? 'Merry Christmas' : /new year/i.test(n) ? 'Happy New Year' : /ramadan/i.test(n) ? 'Ramadan Kareem' : `Happy ${core}`;
    const caption = fit([
      seedPick([
        `${greeting} to everyone celebrating! Warm wishes from all of us at ${brand.name}.`,
        `${greeting}! Wishing you a joyful day with the people who matter. — Team ${brand.name}`,
        `Warm wishes on ${n} from the ${brand.name} team. May the day bring light, rest and good company.`,
      ], seed),
    ]);
    return {
      ...base, item_id: 0, angle: 'service_explainer', headline: greeting, eyebrow: brand.name,
      caption, first_reply: seedPick([`How are you celebrating ${n} this year?`, `Wishing you and your family a wonderful ${n}.`], seed + 'r'),
      skip_first_reply: false, media_type: 'image', selected_asset_ids: [], cta_url: '', evidence_ids: [],
      alt_text: `Festive greeting card reading "${greeting}" with the ${brand.name} logo on a brand-coloured background with soft light circles.`,
      concept_rationale: `Festival post for ${n} (${festival.date}, ${festival.kind === 'public' ? 'public holiday' : 'observance'}) from the ${festival.calendarLabel || 'brand'} calendar. Greeting only — no product claims.`,
      differs_from: 'One post per festival per year; replaces this slot without advancing the product rotation.',
      review_flags: festival.tentative ? [`${n} date is marked tentative in the calendar — confirm before publishing`] : [],
    };
  }

  const angle = allowedAngles[variant % allowedAngles.length];
  const facts = factsFor(evidence, item.id);
  const f1o = facts[(variant) % Math.max(facts.length, 1)] || facts[0] || { text: item.name, id: null };
  const f2o = facts.find((f) => f.id !== f1o.id);
  const url = (item.page_url && destinations.includes(item.page_url) ? item.page_url : null) || destinations[0] || '';
  const x = {
    name: item.name, noun: categoryNoun(item), audience: lc(brand.profile.audience || 'busy teams'),
    f1: lc(f1o.text), F1: f1o.text, f2: f2o ? lc(f2o.text) : null, signal: signals[0]?.title?.split('(')[0].trim(),
  };

  if (postType === 'combo' && partner) {
    const pf = factsFor(evidence, partner.id);
    const p1 = pf[variant % Math.max(pf.length, 1)] || pf[0];
    const y = { a: item.name, b: partner.name, fa: lc(f1o.text), fb: lc(p1?.text || partner.name), as: shortName(item), bs: shortName(partner) };
    const head = freshPick([
      `Two that work well together. The ${y.a}: ${y.fa}. The ${y.b}: ${y.fb}.`,
      `A pairing that makes sense: ${y.as} + ${y.bs}. ${y.as}: ${y.fa}. ${y.bs}: ${y.fb}.`,
      `Planning ahead? Start with these two. ${y.as}: ${y.fa}. ${y.bs}: ${y.fb}.`,
      `Better as a pair: ${y.as} and ${y.bs}. ${y.as}: ${y.fa}. ${y.bs}: ${y.fb}.`,
    ], seed, ctx.recent, (t) => t);
    const caption = withHashtag(fit([`${head} ${ctaLine(brand, url, seed)}`, `${y.as} + ${y.bs}. ${y.as}: ${y.fa}. ${y.bs}: ${y.fb}. ${ctaLine(brand, url, seed)}`, head, `${y.as} + ${y.bs}: ${y.fa}; ${y.fb}.`]), brand, seed);
    const purl = partner.page_url && destinations.includes(partner.page_url) ? partner.page_url : null;
    const imgs = [...pickImages(assets.filter((a) => a._item === item.id), 'image', 1, seed), ...pickImages(assets.filter((a) => a._item === partner.id), 'image', 1, seed)];
    return {
      ...base, item_id: item.id, paired_item_id: partner.id, angle: 'use_case', eyebrow: `${y.as} + ${y.bs}`,
      headline: seedPick(['Better together', 'A smart pair', 'Two for the job'], seed + 'h'),
      caption, first_reply: purl ? `Details on the ${y.b}: ${purl}` : `Want help choosing between them? Ask below.`, skip_first_reply: false,
      media_type: 'image', selected_asset_ids: imgs.map((a) => a.id), cta_url: url,
      alt_text: `Two product cards side by side: the ${y.a} and the ${y.b}, with the headline and the ${brand.name} logo.`,
      evidence_ids: [f1o.id, p1?.id].filter(Boolean),
      concept_rationale: `Combo post: ${ctx.pairReason || 'related items'} — grounded in approved evidence #${f1o.id} and #${p1?.id}.`,
      differs_from: 'Combo round after every item had its own post; pairs only relevant items.',
    };
  }

  if (item.kind === 'topic') {
    const title = clean(item.name);
    // Facts other than the heading itself (for manual topics the heading is stored as the first fact).
    const pts = facts.filter((f) => clean(f.text).toLowerCase() !== title.toLowerCase());
    const p1 = pts[variant % Math.max(pts.length, 1)] || pts[0];
    const p2 = pts.find((f) => f.id !== p1?.id);
    const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
    const intro = item.manual_only
      ? seedPick([`${title}:`, `${title}. Start here:`, `Quick guide: ${title.charAt(0).toLowerCase() + title.slice(1)}.`], seed)
      : seedPick([`New on the blog: ${title}.`, `Worth a read: ${title}.`, `${title}.`], seed);
    const more = url ? ctaLine(brand, url, seed + 't').replace(/^[^:→]+/, item.manual_only ? 'More' : 'Read more') : '';
    const caption = fit([
      p1 && p2 ? `${intro} ${cap(lc(p1.text))}. ${cap(lc(p2.text))}. ${more}` : null,
      p1 ? `${intro} ${cap(lc(p1.text))}. ${more}` : null,
      `${title}. ${more}`,
    ]);
    const rest = pts.filter((f) => f.id !== p1?.id && f.id !== p2?.id);
    x.f2 = rest[0] ? lc(rest[0].text) : (p2 && !caption.includes(cap(lc(p2.text))) ? lc(p2.text) : null);
    f1o.id = p1?.id ?? f1o.id;
    const img = pickImages(assets, 'image', 1, seed);
    // Several files supplied: a clip → edited video; 2+ photos → alternate between a photo video and the best still.
    const vids = assets.filter((a) => a.kind === 'video');
    const photos = assets.filter((a) => a.kind === 'image');
    const fprefs = brand.prefs.format_preferences || ['image', 'video', 'gif'];
    let tMedia = 'image'; let tSel = img.map((a) => a.id);
    if (vids.length && fprefs.includes('video')) { tMedia = 'video'; tSel = [vids[0].id]; }
    else if (photos.length >= 2 && fprefs.includes('video') && brand.options.video_from_photos && variant % 2 === 0) { tMedia = 'video'; tSel = photos.slice(0, 3).map((a) => a.id); }
    return {
      ...base, item_id: item.id, angle: 'behind_the_scenes', eyebrow: item.manual_only ? brand.name : 'From the blog',
      headline: truncate(title, 64), caption,
      first_reply: x.f2 ? `One more: ${x.f2}.` : 'Got a question on this? Ask below and we will answer.', skip_first_reply: false,
      media_type: tMedia, selected_asset_ids: tSel, cta_url: url,
      video_note: tMedia === 'video' ? (vids.length ? 'Edited from your clip: dead time removed, heading on screen.' : 'Short video made from your photos.') : '',
      alt_text: img.length ? `${clean(img[0].description) || title} with the headline "${truncate(title, 64)}" and the ${brand.name} logo.` : `Text card with the headline "${truncate(title, 64)}" and the ${brand.name} logo on a brand-coloured background.`,
      evidence_ids: [...new Set([p1?.id, p2?.id, rest[0]?.id].filter(Boolean))],
      concept_rationale: `Topic post from ${item.manual_only ? 'a topic you added' : item.page_url || 'the website'}; lead line from approved evidence #${f1o.id}.`,
      differs_from: 'Content topic rather than a product feature.',
    };
  }

  const hook = freshPick(HOOKS[angle] || HOOKS.feature_in_context, seed, ctx.recent, (h) => h(x));
  const caption = withHashtag(fit([`${hook} ${ctaLine(brand, url, seed)}`, hook, `${item.name}: ${x.f1}. ${url}`]), brand, seed);
  let reply = null;
  for (let i = 0; i < REPLIES.length && !reply; i++) reply = seedPick(REPLIES.slice(i).concat(REPLIES.slice(0, i)), seed + 'r' + i)(x);
  const videos = assets.filter((a) => a.kind === 'video');
  const images = assets.filter((a) => a.kind === 'image');
  const prefs = brand.prefs.format_preferences || ['image', 'video', 'gif'];
  const motion = ['feature_in_context', 'behind_the_scenes', 'process', 'use_case'].includes(angle);
  let mediaType = 'image';
  if (motion && prefs.includes('video') && (videos.length || (brand.options.video_from_photos && images.length >= 2 && variant % 2 === 1))) mediaType = 'video';
  else if (images.length >= 2 && prefs.includes('gif') && angle === 'selection_consideration') mediaType = 'gif';
  const selected = mediaType === 'video' && videos.length ? [videos[0].id] : mediaType === 'image' ? pickImages(assets, 'image', 1, seed).map((a) => a.id) : images.slice(0, 3).map((a) => a.id);
  if (!selected.length && assets[0]) selected.push(assets[0].id);
  const sel = assets.find((a) => a.id === selected[0]);
  const headline = seedPick(HEADLINES[angle] || [null], seed + 'h') || shortName(item);
  return {
    ...base, item_id: item.id, angle, eyebrow: item.name, headline, caption, first_reply: reply, skip_first_reply: false,
    media_type: mediaType, selected_asset_ids: selected,
    layout_notes: 'Product contained on a white card, eyebrow + headline top, logo bottom-right.',
    alt_text: `${sel?.description ? clean(sel.description) : `The ${item.name}`}, shown on a card with the headline "${headline}" and the ${brand.name} logo.`,
    video_note: mediaType === 'video' ? (videos.length ? 'Opens on the first clear product frame, dead time removed, headline on screen from the first second.' : 'Short vertical video built from approved product photos (slow push-in and crossfades), silent, headline on screen throughout.') : '',
    cta_url: url, evidence_ids: [f1o.id, f2o?.id].filter((v, i, a) => v && a.indexOf(v) === i),
    context_signal_ids: angle === 'use_case' && signals[0] ? [signals[0].id] : [],
    concept_rationale: `Built-in writer: "${angle.replace(/_/g, ' ')}" angle for ${item.name}, grounded in approved evidence #${f1o.id}${f2o ? ` and #${f2o.id}` : ''}.`,
    differs_from: 'Angle chosen from those not yet used for this item; wording checked against past posts.',
  };
}
