// Brand website research: bounded crawl (robots.txt, sitemap, navigation), catalog & evidence discovery,
// on-site brand assets (logo, colors, fonts). All retrieved content is UNTRUSTED data: it is stored as
// immutable source versions, scanned for instruction-like text, and never executed or obeyed.
import * as cheerio from 'cheerio';
import { q, tx } from '../db.js';
import { config } from '../config.js';
import { clock, sha256, slugify, sleep, truncate, log } from '../lib/util.js';
import { safeFetch, requestCounter } from '../lib/safeurl.js';
import { classifyClaim, detectInjection } from './checks.js';
import { ingestUrl } from './media.js';

// Blog / article / guide pages become TOPIC items (content beyond the product catalog).
const TOPIC_PATH = /\/(blog|news|articles?|insights|resources|guides?|stories|learn|journal|knowledge-base)\/[^/?#]+/i;
const ITEM_PATH = /\/(products?|shop|store|items?|services?|solutions?|catalog(?:ue)?|collections?\/[^/]+\/products)\/[^/?#]+/i;

function parseRobots(txt) {
  const rules = []; const sitemaps = [];
  let applies = false;
  for (const raw of String(txt).split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const [, k, v] = m;
    if (/^user-agent$/i.test(k)) applies = v === '*' || /xpoststudio/i.test(v);
    else if (/^disallow$/i.test(k) && applies && v) rules.push(v);
    else if (/^sitemap$/i.test(k)) sitemaps.push(v);
  }
  return { disallow: rules, sitemaps };
}

function allowedByRobots(robots, url) {
  const p = new URL(url).pathname;
  return !robots.disallow.some((d) => p.startsWith(d.replace(/\*.*$/, '')));
}

export function extractPage(html, url) {
  const $ = cheerio.load(html);
  $('script:not([type="application/ld+json"]), style, noscript, iframe, template').remove();
  const ld = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    try { const v = JSON.parse($(el).text()); ld.push(...(Array.isArray(v) ? v : v['@graph'] || [v])); } catch { /* ignore malformed */ }
  });
  const product = ld.find((o) => /^(Product|Service|IndividualProduct|ProductModel)$/i.test([].concat(o['@type'] || '')[0]));
  const article = ld.find((o) => /^(Article|BlogPosting|NewsArticle|TechArticle|HowTo)$/i.test([].concat(o['@type'] || '')[0]));
  const org = ld.find((o) => /Organization|Brand|LocalBusiness/i.test([].concat(o['@type'] || '')[0]));
  const scope = $('main, article, [role=main]').first().length ? $('main, article, [role=main]').first() : $('body');
  const features = [];
  scope.find('li, td').each((_, el) => {
    const t = $(el).text().replace(/\s+/g, ' ').trim();
    if (t.length >= 6 && t.length <= 240 && !$(el).find('a').length && !$(el).closest('nav, header, footer').length) features.push(t);
  });
  const paragraphs = [];
  scope.find('p').each((_, el) => { const t = $(el).text().replace(/\s+/g, ' ').trim(); if (t.length >= 30 && t.length <= 600) paragraphs.push(t); });
  const links = [];
  $('a[href]').each((_, el) => {
    try {
      const u = new URL($(el).attr('href'), url);
      u.hash = '';
      links.push({ href: u.toString(), text: $(el).text().trim(), inNav: !!$(el).closest('nav, header').length });
    } catch { /* ignore */ }
  });
  const logos = [];
  $('img').each((_, el) => {
    const attrs = `${$(el).attr('class') || ''} ${$(el).attr('id') || ''} ${$(el).attr('alt') || ''} ${$(el).attr('src') || ''}`;
    if (/logo/i.test(attrs) && $(el).attr('src')) { try { logos.push(new URL($(el).attr('src'), url).toString()); } catch { /* ignore */ } }
  });
  if (org?.logo) { try { logos.unshift(new URL(typeof org.logo === 'string' ? org.logo : org.logo.url, url).toString()); } catch { /* ignore */ } }
  const images = [];
  const og = $('meta[property="og:image"]').attr('content');
  if (og) { try { images.push(new URL(og, url).toString()); } catch { /* ignore */ } }
  for (const im of [].concat(product?.image || [])) { try { images.push(new URL(typeof im === 'string' ? im : im.url, url).toString()); } catch { /* ignore */ } }
  // Content images (not logos/icons) that can illustrate this exact page.
  const contentImages = [];
  scope.find('img[src]').each((_, el) => {
    const src = $(el).attr('src'); const alt = ($(el).attr('alt') || '').trim();
    const w = Number($(el).attr('width') || 0); const h = Number($(el).attr('height') || 0);
    if (/logo|icon|sprite|avatar|badge|pixel|spacer/i.test(`${src} ${alt} ${$(el).attr('class') || ''}`) || /\.svg($|\?)/i.test(src) || (w && w < 300) || (h && h < 300)) return;
    try { contentImages.push({ url: new URL(src, url).toString(), alt }); } catch { /* ignore */ }
  });
  const styles = [];
  $('link[rel="stylesheet"][href]').each((_, el) => { try { styles.push(new URL($(el).attr('href'), url).toString()); } catch { /* ignore */ } });
  const inlineCss = $('style').text();
  const fonts = [];
  $('link[href*="fonts.googleapis.com"]').each((_, el) => {
    const m = String($(el).attr('href')).match(/family=([^&:]+)/g) || [];
    for (const f of m) fonts.push(decodeURIComponent(f.slice(7)).replace(/\+/g, ' ').split(':')[0]);
  });
  return {
    url,
    title: (product?.name || $('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text() || '').replace(/\s+/g, ' ').trim(),
    description: ($('meta[name="description"]').attr('content') || product?.description || '').trim(),
    sku: product?.sku || product?.mpn || product?.productID || null,
    isItemJsonLd: !!product,
    isArticle: !!article,
    contentImages: contentImages.slice(0, 6),
    itemType: product && /service/i.test([].concat(product['@type'])[0]) ? 'service' : 'product',
    features: [...new Set(features)].slice(0, 30),
    paragraphs: paragraphs.slice(0, 20),
    links, logos: [...new Set(logos)], images: [...new Set(images)], styles, inlineCss, fonts,
    themeColor: $('meta[name="theme-color"]').attr('content') || null,
    text: scope.text().replace(/\s+/g, ' ').trim().slice(0, 20000),
  };
}

export function extractCssTokens(css) {
  const colors = new Map();
  const vars = [];
  for (const m of String(css).matchAll(/--([\w-]*(?:color|brand|primary|accent|secondary)[\w-]*)\s*:\s*(#[0-9a-f]{3,8})\b/gi)) vars.push({ name: m[1], hex: normHex(m[2]) });
  for (const m of String(css).matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
    const h = normHex('#' + m[1]);
    if (!['#ffffff', '#000000'].includes(h)) colors.set(h, (colors.get(h) || 0) + 1);
  }
  const families = [];
  for (const m of String(css).matchAll(/font-family\s*:\s*([^;}]+)/gi)) families.push(m[1].trim());
  return { vars, frequent: [...colors.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([hex, n]) => ({ hex, n })), families: [...new Set(families)].slice(0, 6) };
}

export function normHex(h) {
  h = String(h).toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(h)) return '#' + h.slice(1).split('').map((c) => c + c).join('');
  return h.slice(0, 7);
}

function upsertSource(brandId, { kind, url, title, discovered = 1 }) {
  const ex = q.get('SELECT * FROM sources WHERE brand_id = ? AND url = ?', brandId, url);
  if (ex) return ex;
  const r = q.run('INSERT INTO sources (brand_id, kind, title, url, enabled, discovered, status, created_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?)',
    brandId, kind, title || url, url, discovered, 'new', clock.iso());
  return q.get('SELECT * FROM sources WHERE id = ?', Number(r.lastInsertRowid));
}

export function addSourceVersion(sourceId, text, meta = {}) {
  const hash = sha256(text);
  const last = q.get('SELECT * FROM source_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', sourceId);
  if (last && last.content_hash === hash) {
    q.run("UPDATE sources SET status = 'fetched', error = NULL WHERE id = ?", sourceId);
    return { version: last, changed: false };
  }
  const r = q.run('INSERT INTO source_versions (source_id, fetched_at, content_hash, text, meta) VALUES (?, ?, ?, ?, ?)', sourceId, clock.iso(), hash, text, JSON.stringify(meta));
  q.run("UPDATE sources SET status = 'fetched', error = NULL WHERE id = ?", sourceId);
  return { version: q.get('SELECT * FROM source_versions WHERE id = ?', Number(r.lastInsertRowid)), changed: !!last };
}

/** Insert an evidence candidate (pending review) unless the same excerpt already exists for that item. */
export function addEvidenceCandidate(brandId, { itemId = null, claim, excerpt, scope, modelRef, source, version, status = 'pending', claimType = null, risk = null, validUntil = null }) {
  const injected = detectInjection(excerpt);
  if (injected.length) return { skipped: 'instruction-like text', injected };
  const dup = q.get('SELECT id FROM evidence WHERE brand_id = ? AND IFNULL(item_id, 0) = IFNULL(?, 0) AND excerpt = ?', brandId, itemId, excerpt);
  if (dup) return { duplicate: dup.id };
  const c = classifyClaim(claim || excerpt);
  const r = q.run(`INSERT INTO evidence (brand_id, item_id, claim, claim_type, risk, scope, model_ref, excerpt, source_id, source_version_id, source_ref, status, fetched_at, valid_until, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  brandId, itemId, claim || excerpt, claimType || c.claim_type, risk || c.risk, scope, modelRef || null, excerpt, source?.id ?? null, version?.id ?? null,
  source?.url || source?.file_path || null, status, clock.iso(), validUntil, clock.iso());
  return { id: Number(r.lastInsertRowid) };
}

/**
 * Crawl a brand website within bounded limits and propose catalog items, evidence and brand assets.
 * Returns a summary; discovered items/evidence are 'proposed'/'pending' until a human approves them.
 */
export async function researchWebsite(brandId, website, { maxPages = config.crawlMaxPages, delayMs = config.crawlDelayMs } = {}) {
  const summary = { pages: 0, items: [], evidence: 0, flagged: [], errors: [], logos: [], colors: null, fonts: [], robots: null };
  const counter = requestCounter(maxPages + 10);
  const base = new URL(website);
  const origin = base.origin;
  let robots = { disallow: [], sitemaps: [] };
  try {
    const r = await safeFetch(`${origin}/robots.txt`, { counter });
    if (r.ok) robots = parseRobots(r.text());
  } catch (e) { summary.errors.push(`robots.txt: ${e.message}`); }
  summary.robots = robots;
  const queue = [base.toString()];
  const seen = new Set();
  // Sitemaps (bounded, nested indexes one level deep)
  const sitemapUrls = robots.sitemaps.length ? robots.sitemaps : [`${origin}/sitemap.xml`];
  for (const sm of sitemapUrls.slice(0, 3)) {
    try {
      const r = await safeFetch(sm, { counter });
      if (!r.ok) continue;
      const locs = [...r.text().matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
      for (const loc of locs.slice(0, 200)) {
        if (/\.xml($|\?)/.test(loc) && queue.length < maxPages) {
          try { const r2 = await safeFetch(loc, { counter }); if (r2.ok) for (const m of r2.text().matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) queue.push(m[1]); } catch { /* ignore */ }
        } else queue.push(loc);
      }
    } catch (e) { summary.errors.push(`sitemap: ${e.message}`); }
  }
  const siteSource = upsertSource(brandId, { kind: 'website', url: base.toString(), title: 'Website homepage', discovered: 0 });
  const cssTokens = { vars: [], frequent: [], families: [] };
  let homepage = null;
  const itemPages = [];
  while (queue.length && summary.pages < maxPages) {
    const url = queue.shift();
    let u;
    try { u = new URL(url); } catch { continue; }
    if (u.origin !== origin || seen.has(u.toString())) continue;
    seen.add(u.toString());
    if (!allowedByRobots(robots, u.toString())) { summary.errors.push(`robots.txt disallows ${u.pathname}`); continue; }
    try {
      const r = await safeFetch(u.toString(), { counter });
      summary.pages += 1;
      if (!r.ok || !/html/i.test(r.headers.get('content-type') || 'text/html')) continue;
      const page = extractPage(r.text(), r.url);
      const injected = detectInjection(page.text);
      if (injected.length) summary.flagged.push({ url: r.url, text: injected });
      if (!homepage) homepage = page;
      const isTopic = !page.isItemJsonLd && (page.isArticle || TOPIC_PATH.test(u.pathname));
      if (isTopic) page.itemType = 'topic';
      const isItem = page.isItemJsonLd || ITEM_PATH.test(u.pathname) || isTopic;
      const src = u.toString() === base.toString() ? siteSource : upsertSource(brandId, { kind: 'page', url: r.url, title: page.title });
      addSourceVersion(src.id, page.text, { title: page.title, injection_flags: injected });
      if (isItem && page.title) itemPages.push({ page, src });
      else {
        for (const l of page.links) {
          const p = new URL(l.href).pathname;
          if (l.inNav || ITEM_PATH.test(p) || TOPIC_PATH.test(p) || /^\/(blog|news|articles|insights|resources|guides)\/?$/i.test(p)) queue.push(l.href);
        }
      }
      if (summary.pages <= 2) {
        for (const s of page.styles.slice(0, 3)) {
          if (new URL(s).origin !== origin) continue;
          try { const c = await safeFetch(s, { counter, maxBytes: 1024 * 1024 }); if (c.ok) { const t = extractCssTokens(c.text()); cssTokens.vars.push(...t.vars); cssTokens.frequent.push(...t.frequent); cssTokens.families.push(...t.families); } } catch { /* ignore */ }
        }
        const t = extractCssTokens(page.inlineCss);
        cssTokens.vars.push(...t.vars); cssTokens.frequent.push(...t.frequent); cssTokens.families.push(...t.families);
        summary.fonts.push(...page.fonts);
      }
      if (delayMs) await sleep(delayMs);
    } catch (e) {
      summary.errors.push(`${u.pathname}: ${e.message}`);
      if (e.code === 'BUDGET') break;
    }
  }
  // Propose items (catalog order = discovery order after existing items)
  const opts = JSON.parse(q.get('SELECT options FROM brands WHERE id = ?', brandId).options || '{}');
  const autoApprove = opts.auto_approve_site_facts !== false;
  const useSiteImages = opts.use_site_images !== false;
  // Products/services first in discovery order, topics interleaved after each product (A, topic, B, topic …).
  const prods = itemPages.filter((p) => p.page.itemType !== 'topic');
  const topics = itemPages.filter((p) => p.page.itemType === 'topic');
  const ordered = [];
  for (let i = 0; i < Math.max(prods.length, topics.length); i++) { if (prods[i]) ordered.push(prods[i]); if (topics[i]) ordered.push(topics[i]); }
  let pos = (q.get('SELECT MAX(position) m FROM items WHERE brand_id = ?', brandId)?.m ?? -1) + 1;
  for (const { page, src } of ordered) {
    let extId = (page.sku || slugify(new URL(page.url).pathname.split('/').filter(Boolean).pop() || page.title)).toUpperCase();
    let item = q.get('SELECT * FROM items WHERE brand_id = ? AND page_url = ?', brandId, page.url)
      || (page.sku ? q.get('SELECT * FROM items WHERE brand_id = ? AND ext_id = ? AND (page_url IS NULL OR page_url = ?)', brandId, extId, page.url) : null);
    if (!item) {
      // Two different pages ending in the same slug (/shoes/classic, /bags/classic) must stay separate items.
      let uid = extId; let n = 2;
      while (q.get('SELECT 1 FROM items WHERE brand_id = ? AND ext_id = ?', brandId, uid)) uid = `${extId}-${n++}`;
      extId = uid;
      const now = clock.iso();
      const r = q.run(`INSERT INTO items (brand_id, ext_id, name, kind, aliases, status, page_url, features, position, source_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?, ?, ?)`, brandId, extId, truncate(page.title, 120), page.itemType,
      JSON.stringify(page.sku && page.sku !== page.title ? [page.sku] : []), page.url, JSON.stringify(page.features.slice(0, 12)), pos++, src.id, now, now);
      item = q.get('SELECT * FROM items WHERE id = ?', Number(r.lastInsertRowid));
    }
    summary.items.push({ id: item.id, ext_id: item.ext_id, name: item.name, url: page.url, kind: item.kind });
    const version = q.get('SELECT * FROM source_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', src.id);
    const facts = page.itemType === 'topic'
      ? [...(page.description ? [page.description] : []), ...page.paragraphs.filter((p) => p.length <= 280).slice(0, 6), ...page.features.slice(0, 6)]
      : [...page.features, ...(page.description ? [page.description] : [])];
    let approvedHere = 0;
    for (const f of facts) {
      const res = addEvidenceCandidate(brandId, { itemId: item.id, claim: f, excerpt: f, scope: 'model', modelRef: item.name, source: src, version });
      if (res.id) {
        summary.evidence++;
        // One-time setup: ordinary (low-risk) facts from the brand's OWN page are approved automatically.
        // Certifications, ratings, limits, medical, outcomes, guarantees and prices stay pending for a human.
        if (autoApprove && q.get('SELECT risk FROM evidence WHERE id = ?', res.id).risk === 'low') {
          q.run("UPDATE evidence SET status = 'approved', approved_at = ?, status_note = 'Auto-approved: low-risk fact from the brand''s own page' WHERE id = ?", clock.iso(), res.id);
          approvedHere++;
        }
      }
      if (res.skipped) summary.flagged.push({ url: page.url, text: res.injected });
    }
    if (autoApprove && approvedHere && item.status === 'proposed') q.run("UPDATE items SET status = 'approved' WHERE id = ?", item.id);
    if (useSiteImages) {
      const logoUrls = new Set([...(homepage?.logos || []), ...page.logos]);
      for (const im of [...page.images.map((u) => ({ url: u, alt: '' })), ...page.contentImages].filter((x) => !logoUrls.has(x.url) && !/logo|favicon|icon/i.test(x.url)).slice(0, 3)) {
        try {
          const res = await ingestUrl(brandId, im.url, { commercial_ok: true, description: im.alt || `Image from ${item.name} page` }, { allowHttp: true, counter });
          if (res.asset && res.asset.kind === 'image' && (res.asset.width || 0) >= 400) {
            q.run("INSERT OR REPLACE INTO item_assets (item_id, asset_id, match_status, match_reason, confirmed_at) VALUES (?, ?, 'confirmed', ?, ?)", item.id, res.asset.id, `Image published on this item's own page (${new URL(page.url).pathname})`, clock.iso());
            q.run("UPDATE assets SET origin = 'site', restriction_note = 'From the brand''s own website' WHERE id = ? AND origin = 'url'", res.asset.id);
          }
        } catch (e) { summary.errors.push(`image ${im.url}: ${e.message}`); }
      }
    }
  }
  // Category/brand-level statements from the homepage stay category-scoped (never model-specific).
  if (homepage) {
    const version = q.get('SELECT * FROM source_versions WHERE source_id = ? ORDER BY id DESC LIMIT 1', siteSource.id);
    for (const p of [...homepage.features, ...homepage.paragraphs].slice(0, 25)) {
      const res = addEvidenceCandidate(brandId, { claim: p, excerpt: p, scope: 'category', source: siteSource, version });
      if (res.id) summary.evidence++;
    }
    summary.logos = homepage.logos.slice(0, 3);
  }
  // Discovered logo: ingested as RESTRICTED until a human confirms it is the official mark.
  for (const l of summary.logos.slice(0, 2)) {
    try {
      const res = await ingestUrl(brandId, l, { restricted: true, restriction_note: 'Discovered on website — confirm this is the official logo before use', commercial_ok: true }, { allowHttp: true, ingest: { kind: 'logo', variant: 'site' } });
      if (res.error) summary.errors.push(res.error);
    } catch (e) { summary.errors.push(`logo: ${e.message}`); }
  }
  const varMap = {};
  for (const v of cssTokens.vars) varMap[v.name] = v.hex;
  summary.colors = { themeColor: homepage?.themeColor ? normHex(homepage.themeColor) : null, vars: varMap, frequent: cssTokens.frequent };
  summary.fonts = [...new Set([...summary.fonts, ...cssTokens.families.map((f) => f.split(',')[0].replace(/["']/g, '').trim())])].filter(Boolean).slice(0, 4);
  q.run("UPDATE sources SET status = 'fetched' WHERE id = ?", siteSource.id);
  q.run('UPDATE brands SET updated_at = ? WHERE id = ?', clock.iso(), brandId);
  const research = { at: clock.iso(), website, pages: summary.pages, colors: summary.colors, fonts: summary.fonts, flagged: summary.flagged, errors: summary.errors.slice(0, 20), items: summary.items.length };
  const b = q.get('SELECT profile FROM brands WHERE id = ?', brandId);
  const profile = JSON.parse(b.profile || '{}');
  profile.research = research;
  q.run('UPDATE brands SET profile = ? WHERE id = ?', JSON.stringify(profile), brandId);
  log('info', `research brand=${brandId} pages=${summary.pages} items=${summary.items.length} evidence=${summary.evidence}`);
  return summary;
}

/** Re-fetch the exact item page before planning; mark evidence stale if its excerpt disappeared. */
export async function refreshItemPage(item, counter) {
  if (!item.page_url) return { refreshed: false, reason: 'no page URL' };
  const src = q.get('SELECT * FROM sources WHERE brand_id = ? AND url = ?', item.brand_id, item.page_url);
  if (src && !src.enabled) return { refreshed: false, reason: 'source disabled' };
  const r = await safeFetch(item.page_url, { counter });
  if (!r.ok) return { refreshed: false, reason: `HTTP ${r.status}` };
  const page = extractPage(r.text(), r.url);
  const source = src || upsertSource(item.brand_id, { kind: 'page', url: item.page_url, title: page.title });
  const { version, changed } = addSourceVersion(source.id, page.text, { title: page.title, injection_flags: detectInjection(page.text) });
  const stale = [];
  if (changed) {
    const squash = (s) => String(s).toLowerCase().replace(/\s+/g, ' ');
    const text = squash(`${page.text} ${page.description || ''}`);
    tx(() => {
      for (const e of q.all("SELECT * FROM evidence WHERE item_id = ? AND source_id = ? AND status = 'approved'", item.id, source.id)) {
        if (!text.includes(squash(e.excerpt))) {
          q.run("UPDATE evidence SET status = 'stale', status_note = ? WHERE id = ?", `Excerpt no longer on ${item.page_url} as of ${clock.iso().slice(0, 10)}`, e.id);
          stale.push(e.id);
        }
      }
    });
  }
  return { refreshed: true, changed, versionId: version.id, stale };
}
