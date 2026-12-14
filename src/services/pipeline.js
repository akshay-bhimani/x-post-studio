// Run orchestration: research → choose subject → plan → validate → render → check → persist draft.
// Also the reviewer lifecycle: edit, approve (Ready), reject, regenerate, mark published.
import fs from 'node:fs';
import path from 'node:path';
import { q, j, tx } from '../db.js';
import { brandDir, config, plannerModeEffective } from '../config.js';
import { clock, log, redact, truncate } from '../lib/util.js';
import { requestCounter } from '../lib/safeurl.js';
import { validatePostText, validateAltText, addUtm, isApprovedDestination, extractUrls } from '../lib/xtext.js';
import { getBrand, approvedHosts, audit, currentSchedule } from './brands.js';
import { syncFromXApi, coverage, upsertPost } from './history.js';
import { evaluateSignals, refreshWeather } from './context.js';
import { pickNext, reserve, commitCoverage, releaseReservation, expireReservations, currentCycle } from './rotation.js';
import { refreshItemPage } from './research.js';
import { usableAssetsForItem, logoAssets } from './media.js';
import { currentStylesheet } from './stylesheet.js';
import { ANGLES, planWithModel, planWithFixture, validatePlanShape, PlannerError } from './planner.js';
import { checkClaims, policyChecks } from './checks.js';
import { checkDuplicates } from './duplicates.js';
import { renderStill, renderVideo, renderGif, renderPhotoVideo, validateStill, validateVideo, validateGif } from './render.js';
import { refreshCalendar, festivalForSlot, brandCalendars, CALENDARS } from './festivals.js';
import { DateTime } from 'luxon';
import { nextSlots } from '../lib/schedule.js';
import { enqueueReadySync, enqueueFailure } from './notify.js';

// ---------------- run bookkeeping ----------------
export function createRun(brandId, job, kind) {
  const r = q.run('INSERT INTO runs (brand_id, job_id, kind, attempt, status, planner, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    brandId, job?.id ?? null, kind, job?.attempts || 1, 'Researching', plannerModeEffective(), clock.iso());
  return Number(r.lastInsertRowid);
}
export function event(runId, level, message, data) {
  q.run('INSERT INTO run_events (run_id, ts, level, message, data) VALUES (?, ?, ?, ?, ?)', runId, clock.iso(), level, redact(message), data ? redact(JSON.stringify(data)).slice(0, 8000) : null);
}
function setRun(runId, fields) {
  const keys = Object.keys(fields);
  q.run(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, ...keys.map((k) => (typeof fields[k] === 'object' && fields[k] !== null ? JSON.stringify(fields[k]) : fields[k])), runId);
}

// ---------------- angle selection ----------------
function angleStats(brandId, itemId) {
  const used = new Map();
  for (const r of q.all("SELECT angle, MAX(COALESCE(posted_at, imported_at)) at FROM history_posts WHERE brand_id = ? AND item_id = ? AND angle IS NOT NULL GROUP BY angle", brandId, itemId)) used.set(r.angle, r.at);
  for (const r of q.all("SELECT angle, MAX(created_at) at FROM drafts WHERE brand_id = ? AND item_id = ? AND status IN ('Needs review','Ready','Published manually') GROUP BY angle", brandId, itemId)) {
    if (!used.has(r.angle) || used.get(r.angle) < r.at) used.set(r.angle, r.at);
  }
  // Performance evidence: mean engagement rate per angle where metrics exist (missing ≠ zero).
  const perf = {};
  for (const r of q.all("SELECT angle, metrics FROM history_posts WHERE brand_id = ? AND angle IS NOT NULL", brandId)) {
    const m = j(r.metrics, {});
    if (m.impressions === undefined) continue;
    const eng = (m.likes ?? 0) + (m.replies ?? 0) * 2 + (m.reposts ?? 0) + (m.clicks ?? 0);
    (perf[r.angle] ||= []).push(m.impressions ? eng / m.impressions : 0);
  }
  return { used, perf: Object.fromEntries(Object.entries(perf).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length])) };
}

export function allowedAngles(brandId, item, evidence, exclude = []) {
  const hasCase = evidence.some((e) => e.claim_type === 'case_study' && e.item_id === item.id);
  let base = ANGLES.filter((a) => (a !== 'service_explainer' || item.kind === 'service') && (a !== 'case_example' || hasCase) && !exclude.includes(a));
  const { used, perf } = angleStats(brandId, item.id);
  // Brand-level freshness: angles used in the last few posts of ANY item go to the back of the queue.
  const recentAngles = q.all("SELECT angle FROM drafts WHERE brand_id = ? AND post_type = 'single' AND status IN ('Needs review','Ready','Published manually') ORDER BY id DESC LIMIT 3", brandId).map((r) => r.angle);
  if (item.kind === 'service') base = ['service_explainer', ...base.filter((a) => a !== 'service_explainer')];
  const unused = base.filter((a) => !used.has(a));
  // Fresh angles first (catalog-defined order, ties broken by observed performance); otherwise least recently used.
  const ordered = unused.length
    ? unused.sort((a, b) => (recentAngles.includes(a) - recentAngles.includes(b)) || (item.kind === 'service' && (b === 'service_explainer') - (a === 'service_explainer')) || (perf[b] ?? 0) - (perf[a] ?? 0) || ANGLES.indexOf(a) - ANGLES.indexOf(b))
    : base.sort((a, b) => String(used.get(a)).localeCompare(String(used.get(b))));
  return ordered;
}

// ---------------- validation of a plan / revision ----------------
const POLICY_REVIEW_CODES = new Set(['manipulative_mentions', 'privacy', 'context_sensitivity']);
export function validateTexts({ brand, itemId, itemIds = null, headline = '', caption, firstReply, skipReply, altText, evidenceIds, contextSensitive = false, draftId = null, angle = null, assetHashes = [], outputDhash = null }) {
  const blocking = []; const review = []; const info = [];
  const cap = validatePostText(caption, 'Caption');
  cap.issues.forEach((m) => blocking.push({ code: 'caption', message: m }));
  let reply = null;
  if (!skipReply) {
    reply = validatePostText(firstReply, 'First reply');
    reply.issues.forEach((m) => blocking.push({ code: 'reply', message: m }));
  }
  const alt = altText !== undefined ? validateAltText(altText) : null;
  alt?.issues.forEach((m) => blocking.push({ code: 'alt', message: m }));
  const hosts = approvedHosts(brand);
  // Artwork text (eyebrow + headline) is checked like copy: unsupported claims stay out of the visuals too.
  const claims = checkClaims({ texts: { Caption: caption, ...(skipReply ? {} : { 'First reply': firstReply }), 'Alt text': altText || '', ...(headline ? { 'Artwork text': headline } : {}) }, itemId, itemIds, brandId: brand.id, citedEvidenceIds: evidenceIds });
  claims.issues.forEach((i) => blocking.push({ code: i.code, message: i.message }));
  const policy = policyChecks({ caption, firstReply, skipReply, prefs: brand.prefs, approvedHosts: hosts, contextSensitive });
  for (const f of policy.flags) (f.severity === 'block' ? blocking : f.severity === 'review' ? review : info).push({ code: f.rule, message: f.message, source: f.source });
  const itemNames = [];
  for (const id of (itemIds && itemIds.length ? itemIds : [itemId]).filter(Boolean)) {
    const it = q.get('SELECT name, ext_id, aliases FROM items WHERE id = ?', id);
    if (it) itemNames.push(it.name, it.ext_id, ...j(it.aliases, []));
  }
  const dup = checkDuplicates({ brandId: brand.id, draftId, itemId, angle, caption, firstReply, evidenceIds, assetHashes, outputDhash, itemNames },
    { boilerplate: [brand.profile.cta, ...(brand.prefs.approved_hashtags || []).map((h) => '#' + String(h).replace(/^#/, ''))].filter(Boolean), thresholds: brand.options.duplicate_thresholds || {}, now: clock.now() });
  for (const r of dup.reasons) (r.soft ? info : blocking).push({ code: `duplicate_${r.code}`, message: r.message });
  return { blocking, review, info, measures: { caption: cap, reply, alt }, claims, policy: { rulesVersion: policy.rulesVersion, rulesReviewed: policy.rulesReviewed }, duplicates: dup };
}

// ---------------- media ----------------
function logoPaths(brand, style) {
  const logos = logoAssets(brand.id).filter((l) => !l.restricted);
  const id = style?.data?.logo?.dark_asset_id || style?.data?.logo?.primary_asset_id; // light panels → dark/primary mark
  const main = (logos.find((l) => l.id === id) || logos.find((l) => l.variant !== 'light') || logos[0])?.stored_path || null;
  const light = (logos.find((l) => l.id === style?.data?.logo?.light_asset_id) || logos.find((l) => l.variant === 'light'))?.stored_path || null;
  return { main, light };
}
function domainOf(brand) { try { return new URL(brand.profile.website).hostname.replace(/^www\./, ''); } catch { return ''; } }

async function renderMedia({ brand, style, plan, assets, outDir, forceKind = null, run, post = { type: 'single' } }) {
  const lp = logoPaths(brand, style);
  const common = { outDir, style, headline: plan.headline, eyebrow: plan.eyebrow || '', logoPath: lp.main, logoLightPath: lp.light, brandName: brand.name, textSignature: brand.options.allow_text_signature, domain: domainOf(brand) };
  const selected = (plan.selected_asset_ids || []).map((id) => assets.find((a) => a.id === id)).filter(Boolean);
  const kind = forceKind || plan.media_type;
  const sourceHashes = selected.map((a) => a.sha256);
  const still = async (opts, hashes = sourceHashes) => {
    const m = await renderStill({ ...common, ...opts });
    const v = await validateStill(m);
    if (!v.ok) throw Object.assign(new Error(`Still failed validation: ${v.issues.join('; ')}`), { code: 'RENDER_INVALID' });
    return { primary: { ...m, validation: v }, source_hashes: hashes, format: 'image' };
  };
  if (post.type === 'festival') return still({ kind: 'festival', seed: post.festival?.key || '' }, []);
  if (post.type === 'combo') {
    const imgs = selected.filter((a) => a.kind === 'image');
    if (imgs.length >= 2) return still({ kind: 'pair', images: imgs.slice(0, 2).map((a) => ({ ...a, label: a._label })) });
  }
  if (post.type === 'topic' && !selected.length) return still({ kind: 'text', lead: post.lead || '' }, []);
  const stillFallback = async (reason) => {
    const img = selected.find((a) => a.kind === 'image') || assets.find((a) => a.kind === 'image');
    if (!img) throw Object.assign(new Error(`${reason}; no approved still available for fallback`), { code: 'NO_FALLBACK' });
    event(run, 'warn', `Media fallback to still: ${reason}`);
    const r = await still({ asset: img }, [...sourceHashes, img.sha256]);
    return { ...r, fallback: { from: kind, reason, to: 'image' } };
  };
  if (kind === 'video') {
    const clip = selected.find((a) => a.kind === 'video') || assets.find((a) => a.kind === 'video');
    if (!clip) {
      const photos = assets.filter((a) => a.kind === 'image');
      if (brand.options.video_from_photos && photos.length) {
        try {
          const m = await renderPhotoVideo({ ...common, assets: [...selected.filter((a) => a.kind === 'image'), ...photos].filter((a, i, arr) => arr.indexOf(a) === i) });
          const v = await validateVideo(m);
          if (v.ok) return { primary: { ...m, validation: v }, source_hashes: photos.map((a) => a.sha256), format: 'video' };
          return stillFallback(`Photo video failed validation: ${v.issues.join('; ')}`);
        } catch (e) { return stillFallback(`Photo video failed (${e.message})`); }
      }
      return stillFallback('No approved clip selected');
    }
    try {
      const m = await renderVideo({ ...common, asset: clip });
      const v = await validateVideo(m);
      if (!v.ok) return stillFallback(`Rendered video failed validation: ${v.issues.join('; ')}`);
      return { primary: { ...m, validation: v }, source_hashes: [...new Set([...sourceHashes, clip.sha256])], format: 'video', captionIssue: m.captionIssue };
    } catch (e) { return stillFallback(`Clip unusable (${e.message})`); }
  }
  if (kind === 'gif') {
    try {
      const m = await renderGif({ ...common, assets: selected.length ? selected : assets });
      const v = await validateGif(m);
      if (!v.ok) return stillFallback(`GIF failed validation: ${v.issues.join('; ')}`);
      return { primary: { ...m, validation: v }, source_hashes: sourceHashes, format: 'gif' };
    } catch (e) { return stillFallback(`GIF render failed (${e.message})`); }
  }
  const img = selected.find((a) => a.kind === 'image') || assets.find((a) => a.kind === 'image');
  if (!img) {
    if (post.type === 'topic') return still({ kind: 'text', lead: post.lead || '' }, []);
    // A still was requested but only video exists: use a video render instead.
    return renderMedia({ brand, style, plan: { ...plan, media_type: 'video' }, assets, outDir, forceKind: 'video', run, post });
  }
  return still({ asset: img }, [img.sha256]);
}

function relMedia(media, base) {
  const rel = (o) => (o && o.file ? { ...o, file: path.relative(base, o.file).split(path.sep).join('/') } : o);
  const out = { ...media, primary: rel(media.primary) };
  if (media.primary?.thumbnail) out.primary.thumbnail = rel(media.primary.thumbnail);
  if (media.primary?.srt) out.primary.srt = rel(media.primary.srt);
  if (media.alternate) { out.alternate = rel(media.alternate); if (media.alternate.thumbnail) out.alternate.thumbnail = rel(media.alternate.thumbnail); }
  return out;
}

function writeAccessibilityFiles(outDir, { altText, media }) {
  if (media.format !== 'video' && altText) fs.writeFileSync(path.join(outDir, 'alt-text.txt'), altText + '\n');
  if (media.format === 'video') {
    const lines = [`Video accessibility notes`, '', `On-screen text: ${media.headline || '(none)'}`, `Audio: ${media.primary.audio}`, media.primary.srt ? 'Captions: captions.srt (from approved transcript)' : 'Captions: no speech captions included', '', media.primary.cutNote || ''];
    fs.writeFileSync(path.join(outDir, 'accessibility.txt'), lines.join('\n') + '\n');
  }
}

// ---------------- context assembly ----------------
function gatherContext(brand, item, partner = null) {
  const ids = [item?.id, partner?.id].filter(Boolean);
  const ph = ids.map(() => '?').join(',') || 'NULL';
  const evidence = q.all(`SELECT * FROM evidence WHERE brand_id = ? AND status = 'approved' AND (item_id IN (${ph}) OR (item_id IS NULL AND scope IN ('brand','category')))
    AND (valid_until IS NULL OR valid_until >= ?) ORDER BY item_id IS NULL, id`, brand.id, ...ids, clock.iso().slice(0, 10));
  const assets = [];
  for (const it of [item, partner].filter(Boolean)) for (const a of usableAssetsForItem(it.id)) if (!assets.some((x) => x.id === a.id)) assets.push({ ...a, _item: it.id, _label: it.name });
  const style = currentStylesheet(brand.id);
  const sig = evaluateSignals(brand, item); // item may be null (festival posts): sensitivity & blackout still apply
  const destinations = [item?.page_url, partner?.page_url, brand.profile.website, ...(brand.prefs.approved_links || [])].filter((u) => u && isApprovedDestination(u, approvedHosts(brand)));
  const recent = [
    ...q.all("SELECT text FROM history_posts WHERE brand_id = ? AND text <> '' ORDER BY posted_at DESC LIMIT 12", brand.id).map((r) => r.text),
    ...(item ? q.all("SELECT r.caption FROM drafts d JOIN draft_revisions r ON r.draft_id = d.id AND r.rev = d.current_rev WHERE d.brand_id = ? AND d.item_id = ? AND d.status IN ('Needs review','Ready','Published manually') ORDER BY d.id DESC LIMIT 6", brand.id, item.id).map((r) => r.caption) : []),
  ];
  return { evidence, assets, style, sig, destinations: [...new Set(destinations)], recent, hashtags: (brand.prefs.approved_hashtags || []).map((h) => '#' + String(h).replace(/^#/, '')) };
}

function applyUtm(brand, plan, draftKey) {
  if (!brand.prefs.use_utm || !plan.cta_url) return plan;
  const tagged = addUtm(plan.cta_url, { source: 'x', medium: 'social', campaign: brand.prefs.utm_campaign || brand.slug, content: draftKey });
  const swap = (t) => String(t || '').split(plan.cta_url).join(tagged);
  return { ...plan, caption: swap(plan.caption), first_reply: swap(plan.first_reply), cta_url: tagged };
}

/** Plan with bounded repair attempts. Returns { plan, validation, attempts, budget, mode }. */
async function planAndValidate({ brand, item, ctx, angles, run, draftId = null, variantStart = 0, extraIssues = [], post = { type: 'single' } }) {
  const mode = post.type === 'festival' ? 'fixture' : plannerModeEffective();
  const budget = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  let repairIssues = extraIssues; let last = null;
  const maxAttempts = mode === 'anthropic' ? config.maxModelCallsPerRun : Math.max(angles.length, 3);
  const itemIds = [item?.id, post.partner?.id].filter(Boolean);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const pctx = { brand, style: ctx.style?.data, item, partner: post.partner || null, pairReason: post.pairReason, postType: post.type, festival: post.festival, cycle: post.cycle,
      evidence: ctx.evidence, assets: ctx.assets, allowedAngles: angles, recent: ctx.recent, signals: ctx.sig.used, destinations: ctx.destinations, hashtags: ctx.hashtags, repairIssues, variant: variantStart + attempt };
    let plan;
    try {
      plan = mode === 'anthropic' ? await planWithModel(pctx, budget) : planWithFixture(pctx);
    } catch (e) {
      if (e instanceof PlannerError && e.code === 'BUDGET' && last) break;
      throw e;
    }
    const shape = validatePlanShape(plan);
    const structural = [...shape.errors];
    if (post.type !== 'festival' && plan.item_id !== item.id) structural.push(`item_id must be ${item.id}`);
    if (post.type === 'combo' && plan.paired_item_id !== post.partner.id) structural.push(`paired_item_id must be ${post.partner.id} for this combo post`);
    if (post.type === 'single' && !angles.includes(plan.angle)) structural.push(`angle must be one of ${angles.join(', ')}`);
    const bad = (plan.selected_asset_ids || []).filter((id) => !ctx.assets.some((a) => a.id === id));
    if (bad.length) structural.push(`asset IDs ${bad.join(', ')} are not confirmed for this item`);
    if (!(plan.selected_asset_ids || []).length && !['festival', 'topic'].includes(post.type)) structural.push('select at least one confirmed asset');
    if (plan.cta_url && !ctx.destinations.includes(plan.cta_url)) structural.push(`cta_url ${plan.cta_url} is not an approved destination`);
    plan.context_signal_ids = (plan.context_signal_ids || []).filter((id) => ctx.sig.used.some((s) => s.id === id));
    const assetHashes = (plan.selected_asset_ids || []).map((id) => ctx.assets.find((a) => a.id === id)?.sha256).filter(Boolean);
    const validation = structural.length ? null : validateTexts({ brand, itemId: item?.id ?? null, itemIds, caption: plan.caption, firstReply: plan.first_reply, skipReply: plan.skip_first_reply, altText: plan.alt_text, headline: [plan.eyebrow, plan.headline].filter(Boolean).join(' — '), evidenceIds: plan.evidence_ids, contextSensitive: ctx.sig.sensitive, draftId, angle: plan.angle, assetHashes });
    last = { plan, validation, structural, attempt: attempt + 1 };
    const issues = [...structural, ...(validation?.blocking || []).map((b) => b.message)];
    event(run, issues.length ? 'warn' : 'info', `Plan attempt ${attempt + 1} (${mode === 'fixture' ? 'built-in writer' : mode}): ${post.type}${plan.angle && post.type === 'single' ? ` / ${plan.angle}` : ''}, ${plan.media_type}${issues.length ? ` — ${issues.length} issue(s)` : ' — passed checks'}`, issues.length ? { issues: issues.slice(0, 8) } : undefined);
    if (!issues.length) break;
    repairIssues = issues;
    if (issues.some((i) => /duplicate|same item and angle|same meaning|near-duplicate|Exact/i.test(i))) angles = angles.filter((a) => a !== plan.angle).concat(plan.angle);
  }
  if (last?.structural?.length) throw new PlannerError(`Plan failed structural validation: ${last.structural.join('; ')}`, 'INVALID_PLAN');
  return { ...last, budget, mode };
}

/** Local date of this run's slot (scheduled) or today in the brand's timezone. */
function slotDateLocal(brand, job) {
  if (job.slot_key) return job.slot_key;
  return DateTime.fromJSDate(clock.now(), { zone: brand.profile.timezone || 'UTC' }).toFormat('yyyy-MM-dd');
}

// ---------------- main generation ----------------
export async function generateDraft({ job, runId }) {
  const brand = getBrand(job.brand_id);
  const payload = j(job.payload, {});
  const kind = job.kind === 'scheduled' ? 'scheduled' : job.kind === 'test' ? 'test' : 'manual';
  const counter = requestCounter(config.maxFetchesPerRun);
  expireReservations();
  // 1. History
  const hist = await syncFromXApi(brand.id);
  if (hist.status !== 'skipped') event(runId, hist.status === 'ok' ? 'info' : 'warn', `X history sync: ${hist.status}${hist.added ? ` (+${hist.added})` : ''}${hist.error ? ` — ${hist.error}` : ''}`);
  const cov = coverage(brand.id);
  event(runId, cov.confidence === 'normal' ? 'info' : 'warn', `History coverage: ${cov.total} posts (${cov.confidence})`, { notes: cov.notes });
  // 2. Context
  const w = await refreshWeather(brand, counter).catch((e) => ({ error: e.message }));
  if (w.error) event(runId, 'warn', `Context provider failed (${w.error}); continuing with an evergreen angle if needed`);
  // 3. Festival day? (scheduled/manual runs without an explicit subject)
  let post = { type: 'single' };
  let pick = { cycle: currentCycle(brand.id), blocked: [] };
  let item = null; let partner = null;
  if (!payload.item_id && kind !== 'test' && brand.options.festival_posts && brandCalendars(brand).length) {
    for (const cal of brandCalendars(brand)) {
      const r = await refreshCalendar(cal);
      if (r.error) event(runId, 'warn', `Festival calendar ${cal} unavailable (${r.error}); using cached dates`);
    }
    const sched = currentSchedule(brand.id);
    const nextSlot = job.slot_key && sched ? DateTime.fromISO(job.slot_key).plus({ days: sched.interval_days }).toFormat('yyyy-MM-dd')
      : (brand.status === 'active' && sched ? (nextSlots(sched, clock.now(), 1)[0]?.key || null) : null);
    const fest = festivalForSlot(brand, slotDateLocal(brand, job), { nextSlot });
    if (fest) {
      post = { type: 'festival', festival: { ...fest, calendarLabel: Object.values(CALENDARS).find((c) => c.id === fest.calendar)?.label } };
      event(runId, 'info', `Festival post: ${fest.name} on ${fest.date} (${fest.kind}${fest.tentative ? ', tentative date' : ''}); the product rotation keeps its place`);
    }
  }
  if (post.type !== 'festival') {
    if (payload.item_id) {
      const it = q.get("SELECT * FROM items WHERE id = ? AND brand_id = ? AND status = 'approved'", payload.item_id, brand.id);
      if (!it) throw new Error('Requested item is not an approved catalog item');
      pick = { item: it, cycle: currentCycle(brand.id), blocked: [] };
    } else pick = pickNext(brand, { signalsFor: (it) => evaluateSignals(brand, it) });
    for (const b of pick.blocked || []) event(runId, 'warn', `Blocked: ${b.name} — ${b.reasons.join('; ')}`);
    if (!pick.item) {
      setRun(runId, { status: 'Blocked', summary: `No eligible item. Needed: ${(pick.needed || []).map((n) => `${n.name}: ${n.reasons.join(', ')}`).join(' | ')}`, finished_at: clock.iso() });
      return { status: 'Blocked' };
    }
    item = pick.item; partner = pick.partner || null;
    post = { type: partner ? 'combo' : item.kind === 'topic' ? 'topic' : 'single', partner, pairReason: pick.pairReason, cycle: pick.cycle };
    setRun(runId, { item_id: item.id });
    event(runId, 'info', `Subject: ${item.name} (${item.ext_id})${partner ? ` + ${partner.name} (${partner.ext_id})` : ''}, rotation cycle ${pick.cycle} (${pick.mode || 'single'})${pick.exception ? ` — exception: ${pick.exception.reason}` : ''}`, { due: pick.dueOrder });
    if (pick.pairReason) event(runId, 'info', pick.pairReason);
    if (evaluateSignals(brand, item).blackout) {
      setRun(runId, { status: 'Blocked', summary: 'Blackout date: no draft prepared for this slot', finished_at: clock.iso() });
      return { status: 'Blocked' };
    }
    // 4. Revisit the exact item page(s)
    for (const it of [item, partner].filter(Boolean)) {
      try {
        const r = await refreshItemPage(it, counter);
        event(runId, 'info', r.refreshed ? `${it.name} page re-read${r.changed ? ' (content changed)' : ' (unchanged)'}${r.stale?.length ? `; ${r.stale.length} evidence row(s) now stale` : ''}` : `${it.name} page not re-read: ${r.reason}`);
      } catch (e) { event(runId, 'warn', `${it.name} page unavailable (${e.message}); using approved evidence on file`); }
    }
  } else if (evaluateSignals(brand, null).blackout) {
    setRun(runId, { status: 'Blocked', summary: 'Blackout date: no draft prepared for this slot', finished_at: clock.iso() });
    return { status: 'Blocked' };
  }
  const ctx = gatherContext(brand, item, partner);
  for (const s of ctx.sig.excluded.slice(0, 10)) event(runId, 'info', `Context excluded: ${s.title} — ${s.reason}`);
  for (const s of ctx.sig.used) event(runId, 'info', `Context usable: ${s.title} — ${s.reason}`, { source: s.url, expires: s.expires_at });
  if (post.type === 'festival' && ctx.sig.sensitive) post.sensitive = true;
  if (!ctx.assets.length && !['festival', 'topic'].includes(post.type)) throw new Error('No confirmed media for the selected item');
  const angles = post.type === 'single' ? allowedAngles(brand.id, item, ctx.evidence) : ['use_case', 'behind_the_scenes', 'service_explainer'];
  if (post.type === 'topic') post.lead = ctx.evidence.find((e) => e.item_id === item.id && e.claim.trim().toLowerCase() !== item.name.trim().toLowerCase())?.claim || '';
  // 5. Plan + validate
  const planned = await planAndValidate({ brand, item, ctx, angles, run: runId, post });
  let plan = applyUtm(brand, planned.plan, `${kind}-${job.id}`);
  setRun(runId, { usage: planned.budget, status: 'Rendering' });
  const title = post.type === 'festival' ? `${plan.headline} — ${post.festival.name}` : post.type === 'combo' ? `${item.name} + ${partner.name}` : post.type === 'topic' ? item.name : `${plan.headline}${plan.eyebrow && plan.eyebrow !== plan.headline ? ` — ${plan.eyebrow}` : ''}`;
  // 6. Draft row (unique per scheduled job) before rendering so files have a home
  const now = clock.iso();
  let draftId;
  try {
    draftId = Number(q.run(`INSERT INTO drafts (brand_id, job_id, run_id, kind, slot_key, item_id, status, current_rev, angle, format, history_check_needed, post_type, extra_item_ids, festival_key, title, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'Rendering', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, brand.id, job.id, runId, kind, job.slot_key, item?.id ?? null, post.type === 'festival' ? 'festival' : plan.angle, plan.media_type,
    cov.needsHistoryCheck ? 1 : 0, post.type, JSON.stringify(partner ? [partner.id] : []), post.festival?.key || null, title, now, now).lastInsertRowid);
  } catch (e) {
    if (/UNIQUE/.test(e.message)) {
      const existing = q.get('SELECT * FROM drafts WHERE job_id = ? AND kind = ?', job.id, 'scheduled');
      if (existing && existing.status !== 'Rendering') { event(runId, 'info', `Slot already produced draft #${existing.id}; not creating another`); setRun(runId, { status: existing.status, draft_id: existing.id, summary: `Slot already produced draft #${existing.id}`, finished_at: clock.iso() }); return { status: existing.status, draftId: existing.id, duplicateSlot: true }; }
      if (existing) { q.run('DELETE FROM drafts WHERE id = ?', existing.id); return generateDraft({ job, runId }); }
    }
    throw e;
  }
  setRun(runId, { draft_id: draftId });
  const outDir = path.join(brandDir(brand.id), 'drafts', String(draftId), 'r1');
  let media;
  try {
    media = await renderMedia({ brand, style: ctx.style, plan, assets: ctx.assets, outDir, run: runId, post });
  } catch (e) {
    q.run('DELETE FROM drafts WHERE id = ?', draftId);
    fs.rmSync(path.dirname(outDir), { recursive: true, force: true });
    // No draft and no rotation change; the job retries the same slot with backoff.
    throw Object.assign(new Error(`Render failed: ${e.message}`), { code: 'RENDER_FAILED' });
  }
  media.headline = plan.headline;
  writeAccessibilityFiles(outDir, { altText: plan.alt_text, media });
  const itemIds = [item?.id, partner?.id].filter(Boolean);
  const finalCheck = validateTexts({ brand, itemId: item?.id ?? null, itemIds, caption: plan.caption, firstReply: plan.first_reply, skipReply: plan.skip_first_reply, altText: media.format === 'video' ? undefined : plan.alt_text, headline: [plan.eyebrow, plan.headline].filter(Boolean).join(' — '), evidenceIds: plan.evidence_ids, contextSensitive: ctx.sig.sensitive, draftId, angle: plan.angle, assetHashes: media.source_hashes, outputDhash: media.primary.dhash });
  const review = [...finalCheck.review];
  if (media.captionIssue) review.push({ code: 'captions', message: media.captionIssue });
  for (const f of plan.review_flags || []) review.push({ code: 'planner_flag', message: f });
  if (post.sensitive) review.push({ code: 'sensitive', message: 'A sensitive local incident is active in this market; confirm a celebratory post is appropriate.' });
  if (cov.needsHistoryCheck) review.push({ code: 'history', message: 'Needs history check: no X history on file and drafting under zero history is not enabled.' });
  if (pick.exception) finalCheck.info.push({ code: 'rotation_exception', message: `Rotation exception (enabled for this brand): ${pick.exception.reason}` });
  if (post.type === 'festival') finalCheck.info.push({ code: 'festival', message: `Festival post for ${post.festival.name}; the product rotation did not advance.` });
  if (post.type === 'combo') finalCheck.info.push({ code: 'combo', message: post.pairReason });
  if (ctx.style?.status !== 'approved') finalCheck.info.push({ code: 'stylesheet', message: 'Stylesheet not yet approved: tentative visual rules used.' });
  if (brand.options.require_approval) review.push({ code: 'approval', message: 'Brand requires human approval before Ready.' });
  const used = ctx.evidence.filter((e) => (plan.evidence_ids || []).includes(e.id));
  const reviewDetails = {
    planner: planned.mode, model: planned.budget.model || null, attempts: planned.attempt, rationale: plan.concept_rationale, differs_from: plan.differs_from, post_type: post.type,
    evidence: used.map((e) => ({ id: e.id, claim: e.claim, scope: e.scope, type: e.claim_type, source: e.source_ref, approved_at: e.approved_at })),
    assets: (plan.selected_asset_ids || []).map((id) => ctx.assets.find((a) => a.id === id)).filter(Boolean).map((a) => ({ id: a.id, file: a.filename, origin: a.origin, origin_ref: a.origin_ref, commercial_ok: !!a.commercial_ok, people: !!a.contains_people, release: !!a.release_on_file, sha256: a.sha256.slice(0, 12) })),
    context: { used: ctx.sig.used.filter((s) => (plan.context_signal_ids || []).includes(s.id)), excluded: ctx.sig.excluded.slice(0, 10) },
    festival: post.festival || null,
    coverage: cov, rotation: { cycle: pick.cycle, mode: pick.mode || 'single', exception: pick.exception || null, due: pick.dueOrder, blocked: pick.blocked, pair: post.pairReason || null },
    duplicates: finalCheck.duplicates, claims: finalCheck.claims, policy: finalCheck.policy, fallback: media.fallback || null,
    cut_note: media.primary.cutNote || null, layout: media.primary.layoutChecks || null,
  };
  const checks = { blocking: finalCheck.blocking, review, info: finalCheck.info, measures: finalCheck.measures, media: media.primary.validation };
  const status = finalCheck.blocking.length || review.length ? 'Needs review' : 'Ready';
  const relativeMedia = relMedia(media, path.join(brandDir(brand.id), 'drafts', String(draftId)));
  tx(() => {
    q.run(`INSERT INTO draft_revisions (draft_id, rev, caption, first_reply, skip_reply, alt_text, headline, cta_url, plan, media, checks, review, reason, created_at)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, draftId, plan.caption, plan.first_reply, plan.skip_first_reply ? 1 : 0, plan.alt_text, plan.headline, plan.cta_url,
    JSON.stringify(plan), JSON.stringify(relativeMedia), JSON.stringify(checks), JSON.stringify(reviewDetails), 'Initial generation', clock.iso());
    q.run('UPDATE drafts SET status = ?, format = ?, updated_at = ? WHERE id = ?', status, media.format, clock.iso(), draftId);
    const draft = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
    const counts = (kind === 'scheduled' || (kind === 'manual' && brand.options.manual_runs_count_for_rotation)) && post.type !== 'festival';
    if (counts && !payload.item_id) {
      if (status === 'Ready') commitCoverage(draft, pick.cycle, pick.exception?.reason || null);
      else reserve(brand.id, item.id, draftId, pick.cycle, 'Awaiting review', partner ? [partner.id] : []);
    }
    if (status === 'Ready' && kind !== 'test') enqueueReadySync(draft);
    setRun(runId, { status, summary: `${title}: ${post.type}${post.type === 'single' ? ` ${plan.angle}` : ''} ${media.format}${media.fallback ? ' (fallback still)' : ''}`, finished_at: clock.iso() });
  });
  event(runId, 'info', `Draft #${draftId} saved as ${status}`);
  log('info', `run ${runId} brand=${brand.id} draft=${draftId} status=${status}`);
  return { status, draftId };
}

// ---------------- reviewer lifecycle ----------------
export function currentRevision(draft) {
  const r = q.get('SELECT * FROM draft_revisions WHERE draft_id = ? AND rev = ?', draft.id, draft.current_rev);
  return r && { ...r, plan: j(r.plan, {}), media: j(r.media, {}), checks: j(r.checks, {}), review: j(r.review, {}) };
}

function revalidateRevision(draft, fields) {
  const brand = getBrand(draft.brand_id);
  const rev = currentRevision(draft);
  const plan = rev.plan;
  const check = validateTexts({ brand, itemId: draft.item_id, itemIds: [draft.item_id, ...j(draft.extra_item_ids, [])].filter(Boolean), headline: [plan.eyebrow, plan.headline].filter(Boolean).join(' — '), caption: fields.caption, firstReply: fields.first_reply, skipReply: fields.skip_reply, altText: rev.media.format === 'video' ? undefined : fields.alt_text, evidenceIds: plan.evidence_ids || [], draftId: draft.id, angle: draft.angle, assetHashes: rev.media.source_hashes || [], outputDhash: rev.media.primary?.dhash });
  // Edited URLs must still be approved destinations (checked in policyChecks) and are re-measured above.
  return check;
}

export const EDITABLE = ['Needs review', 'Ready'];

export function saveEdit(draftId, fields, userId) {
  const draft = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
  if (!draft || !EDITABLE.includes(draft.status)) return { ok: false, error: `Only drafts that are Ready or Needs review can be edited (this one is ${draft?.status || 'missing'}).`, check: { blocking: [] } };
  const rev = currentRevision(draft);
  const next = { caption: String(fields.caption ?? rev.caption).normalize('NFC'), first_reply: String(fields.first_reply ?? rev.first_reply ?? '').normalize('NFC'), skip_reply: fields.skip_reply ? 1 : 0, alt_text: String(fields.alt_text ?? rev.alt_text ?? '').normalize('NFC') };
  const check = revalidateRevision(draft, next);
  const prevReview = (rev.checks.review || []).filter((r) => !['planner_flag'].includes(r.code) || fields.keep_flags);
  // Keep earlier non-text flags (e.g. captions, history), replace text-derived policy flags with the fresh ones.
  const freshCodes = new Set(check.review.map((r) => r.code));
  const kept = prevReview.filter((r) => r.code !== 'approval' && !freshCodes.has(r.code) && !POLICY_REVIEW_CODES.has(r.code));
  const checks = { blocking: check.blocking, review: [...kept, ...check.review], info: check.info, measures: check.measures, media: rev.checks.media };
  tx(() => {
    const cur = q.get('SELECT status, current_rev FROM drafts WHERE id = ?', draftId);
    if (!EDITABLE.includes(cur.status)) throw new Error(`Draft is now ${cur.status}; edit not saved`);
    const n = cur.current_rev + 1;
    q.run(`INSERT INTO draft_revisions (draft_id, rev, caption, first_reply, skip_reply, alt_text, headline, cta_url, plan, media, checks, review, reason, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, draftId, n, next.caption, next.first_reply, next.skip_reply, next.alt_text, rev.headline, rev.cta_url,
    JSON.stringify(rev.plan), JSON.stringify(rev.media), JSON.stringify(checks), JSON.stringify({ ...rev.review, duplicates: check.duplicates, claims: check.claims }), 'Reviewer edit', userId, clock.iso());
    // A Ready draft whose edit introduces blocking issues or new review flags drops back to Needs review.
    const status = cur.status === 'Ready' && (check.blocking.length || check.review.length) ? 'Needs review' : cur.status;
    q.run('UPDATE drafts SET current_rev = ?, status = ?, updated_at = ? WHERE id = ?', n, status, clock.iso(), draftId);
  });
  audit(userId, draft.brand_id, 'draft.edit', String(draftId));
  return { ok: !check.blocking.length, check };
}

export function approve(draftId, userId) {
  const draft = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
  if (!draft || draft.status !== 'Needs review') return { ok: false, error: 'Only drafts in Needs review can be approved.' };
  const rev = currentRevision(draft);
  const check = revalidateRevision(draft, { caption: rev.caption, first_reply: rev.first_reply, skip_reply: rev.skip_reply, alt_text: rev.alt_text });
  if (check.blocking.length) return { ok: false, error: `Cannot mark Ready: ${check.blocking.map((b) => b.message).join('; ')}` };
  const unresolvedNew = check.review.filter((r) => !(rev.checks.review || []).some((x) => x.code === r.code));
  if (unresolvedNew.length) return { ok: false, error: `New issue(s) since the last check — review them first: ${unresolvedNew.map((r) => r.message).join('; ')}` };
  if (!rev.checks.media?.ok) return { ok: false, error: 'Media has not passed validation; regenerate media first.' };
  tx(() => {
    q.run("UPDATE drafts SET status = 'Ready', approved_by = ?, approved_at = ?, updated_at = ? WHERE id = ?", userId, clock.iso(), clock.iso(), draftId);
    const d = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
    if (q.get("SELECT 1 FROM reservations WHERE draft_id = ? AND status = 'pending'", draftId)) commitCoverage(d, null, rev.review?.rotation?.exception?.reason || null);
    if (d.kind !== 'test') enqueueReadySync(d);
    if (d.run_id) q.run("UPDATE runs SET status = 'Ready' WHERE id = ?", d.run_id);
  });
  audit(userId, draft.brand_id, 'draft.approve', String(draftId));
  return { ok: true };
}

export function reject(draftId, userId, reason) {
  const draft = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
  if (!draft || !EDITABLE.includes(draft.status)) return { ok: false, error: `Only drafts that are Ready or Needs review can be rejected (this one is ${draft?.status || 'missing'}).` };
  tx(() => {
    q.run("UPDATE drafts SET status = 'Rejected', rejected_by = ?, rejected_at = ?, updated_at = ? WHERE id = ?", userId, clock.iso(), clock.iso(), draftId);
    releaseReservation(draftId, `Rejected: ${reason || 'no reason given'}`);
    // A rejected Ready post no longer counts: its item(s) become due again in this round.
    q.run('DELETE FROM rotation_coverage WHERE draft_id = ?', draftId);
    q.run('UPDATE drafts SET counts_for_rotation = 0 WHERE id = ?', draftId);
  });
  audit(userId, draft.brand_id, 'draft.reject', String(draftId), { reason });
  return { ok: true };
}

export function markPublished(draftId, { url, date }, userId) {
  const draft = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
  const m = String(url || '').trim().match(/^https:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d{5,25})(?:[/?#].*)?$/);
  if (!m) return { ok: false, error: 'Enter the live post URL, e.g. https://x.com/handle/status/1234567890' };
  if (!date || Number.isNaN(Date.parse(date))) return { ok: false, error: 'Enter the publication date' };
  if (!['Ready', 'Needs review'].includes(draft.status)) return { ok: false, error: `Draft is ${draft.status}` };
  const rev = currentRevision(draft);
  tx(() => {
    q.run("UPDATE drafts SET status = 'Published manually', published_url = ?, published_at = ?, published_by = ?, updated_at = ? WHERE id = ?", url.trim(), new Date(date).toISOString(), userId, clock.iso(), draftId);
    upsertPost(draft.brand_id, { post_id: m[2], url: url.trim(), text: rev.caption, posted_at: date, source: 'published_draft', draft_id: draftId, item_id: draft.item_id, angle: draft.angle, media_hashes: rev.media.source_hashes || [] });
    q.run('UPDATE history_posts SET draft_id = ?, item_id = ?, angle = ? WHERE brand_id = ? AND post_id = ?', draftId, draft.item_id, draft.angle, draft.brand_id, m[2]);
    if (q.get("SELECT 1 FROM reservations WHERE draft_id = ? AND status = 'pending'", draftId)) commitCoverage(draft);
    if (draft.run_id) q.run("UPDATE runs SET status = 'Published manually' WHERE id = ?", draft.run_id);
  });
  audit(userId, draft.brand_id, 'draft.published', String(draftId), { url: url.trim() });
  return { ok: true };
}

/** Regenerate caption | media | angle | alternate_video as a NEW REVISION. Never consumes a scheduled slot. */
export async function regenerate({ draftId, part: requestedPart, userId, runId }) {
  let part = requestedPart;
  const draft = q.get('SELECT * FROM drafts WHERE id = ?', draftId);
  if (!draft || !EDITABLE.includes(draft.status)) throw new Error(`Draft #${draftId} is ${draft?.status || 'missing'}; only Ready or Needs review drafts can be regenerated`);
  const brand = getBrand(draft.brand_id);
  const item = draft.item_id ? q.get('SELECT * FROM items WHERE id = ?', draft.item_id) : null;
  const partner = j(draft.extra_item_ids, []).map((id) => q.get('SELECT * FROM items WHERE id = ?', id)).filter(Boolean)[0] || null;
  const rev = currentRevision(draft);
  const ctx = gatherContext(brand, item, partner);
  const ptype = draft.post_type || 'single';
  const post = { type: ptype, partner, pairReason: rev.review?.rotation?.pair, festival: rev.review?.festival || null, lead: ptype === 'topic' ? (ctx.evidence.find((e) => e.item_id === item?.id && e.claim.trim().toLowerCase() !== item.name.trim().toLowerCase())?.claim || '') : '' };
  if (ptype !== 'single' && part === 'angle') part = 'caption'; // combo/festival/topic posts have a fixed framing
  let plan = { ...rev.plan };
  let media = rev.media;
  const n = draft.current_rev + 1;
  const base = path.join(brandDir(brand.id), 'drafts', String(draftId));
  const outDir = path.join(base, `r${n}`);
  event(runId, 'info', `Regenerating ${part} for draft #${draftId} (revision ${n})`);
  if (part === 'caption' || part === 'angle') {
    const angles = ptype !== 'single' ? ['use_case', 'behind_the_scenes', 'service_explainer'] : part === 'angle' ? allowedAngles(brand.id, item, ctx.evidence, [draft.angle]) : [draft.angle];
    const planned = await planAndValidate({ brand, item, ctx, angles, run: runId, draftId, variantStart: n, post, extraIssues: [`Write a clearly different ${part === 'caption' ? 'caption for the same angle' : 'angle'} than: "${truncate(rev.caption, 200)}"`] });
    plan = part === 'caption' ? { ...plan, caption: planned.plan.caption, first_reply: planned.plan.first_reply, skip_first_reply: planned.plan.skip_first_reply, evidence_ids: planned.plan.evidence_ids, headline: plan.headline } : planned.plan;
    plan = applyUtm(brand, plan, `regen-${draftId}-${n}`);
  }
  if (part === 'media' || part === 'angle') {
    const alt = part === 'media' ? { ...plan, selected_asset_ids: rotateAssets(plan.selected_asset_ids, ctx.assets, plan.media_type) } : plan;
    media = { ...(await renderMedia({ brand, style: ctx.style, plan: alt, assets: ctx.assets, outDir, run: runId, post })), headline: plan.headline };
    plan = alt;
    writeAccessibilityFiles(outDir, { altText: plan.alt_text, media });
    media = relMedia(media, base);
  }
  if (part === 'alternate_video') {
    const clip = ctx.assets.find((a) => a.kind === 'video');
    if (!clip) throw new Error('No approved clip is available for an alternate video');
    const { renderVideo: rv, validateVideo: vv } = await import('./render.js');
    const m = await rv({ outDir, asset: clip, style: ctx.style, headline: plan.headline, logoPath: logoPaths(brand, ctx.style).main, brandName: brand.name, textSignature: brand.options.allow_text_signature });
    const v = await vv(m);
    if (!v.ok) throw new Error(`Alternate video failed validation: ${v.issues.join('; ')}`);
    media = { ...rev.media, alternate: relMedia({ primary: { ...m, validation: v } }, base).primary, alternate_caption: null };
  }
  const check = validateTexts({ brand, itemId: item?.id ?? null, itemIds: [item?.id, partner?.id].filter(Boolean), headline: [plan.eyebrow, plan.headline].filter(Boolean).join(' — '), caption: plan.caption, firstReply: plan.first_reply, skipReply: plan.skip_first_reply, altText: (media.format || draft.format) === 'video' ? undefined : plan.alt_text, evidenceIds: plan.evidence_ids, draftId, angle: plan.angle, assetHashes: media.source_hashes || [], outputDhash: media.primary?.dhash });
  const freshCodes = new Set(check.review.map((r) => r.code));
  const review = (rev.checks.review || []).filter((r) => !['planner_flag', 'approval'].includes(r.code) && !freshCodes.has(r.code) && !POLICY_REVIEW_CODES.has(r.code));
  review.push(...check.review);
  for (const f of plan.review_flags || []) review.push({ code: 'planner_flag', message: f });
  const checks = { blocking: check.blocking, review, info: check.info, measures: check.measures, media: media.primary?.validation };
  tx(() => {
    // Re-read: the reviewer may have approved, rejected or published while this regeneration was running.
    const cur = q.get('SELECT status, current_rev FROM drafts WHERE id = ?', draftId);
    if (!EDITABLE.includes(cur.status) || cur.current_rev !== draft.current_rev) throw new Error(`Draft #${draftId} changed while regenerating (now ${cur.status}, revision ${cur.current_rev}); nothing was overwritten — regenerate again if still needed`);
    q.run(`INSERT INTO draft_revisions (draft_id, rev, caption, first_reply, skip_reply, alt_text, headline, cta_url, plan, media, checks, review, reason, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, draftId, n, plan.caption, plan.first_reply, plan.skip_first_reply ? 1 : 0, plan.alt_text, plan.headline, plan.cta_url,
    JSON.stringify(plan), JSON.stringify(media), JSON.stringify(checks), JSON.stringify({ ...rev.review, ...reviewFromPlan(plan, ctx), duplicates: check.duplicates, claims: check.claims, fallback: media.fallback || null, cut_note: part === 'caption' ? rev.review.cut_note : media.primary?.cutNote || null }), `Regenerated ${part}`, userId, clock.iso());
    const status = cur.status === 'Ready' && (check.blocking.length || review.length) ? 'Needs review' : cur.status;
    q.run('UPDATE drafts SET current_rev = ?, angle = ?, format = ?, status = ?, updated_at = ? WHERE id = ?', n, plan.angle, media.format || draft.format, status, clock.iso(), draftId);
  });
  setRun(runId, { status: q.get('SELECT status FROM drafts WHERE id = ?', draftId).status, draft_id: draftId, item_id: item?.id ?? null, summary: `Regenerated ${part} for draft #${draftId}`, finished_at: clock.iso() });
  audit(userId, brand.id, 'draft.regenerate', String(draftId), { part });
  return { status: 'regenerated', draftId, rev: n };
}

function reviewFromPlan(plan, ctx) {
  return {
    rationale: plan.concept_rationale, differs_from: plan.differs_from,
    evidence: ctx.evidence.filter((e) => (plan.evidence_ids || []).includes(e.id)).map((e) => ({ id: e.id, claim: e.claim, scope: e.scope, type: e.claim_type, source: e.source_ref, approved_at: e.approved_at })),
    assets: (plan.selected_asset_ids || []).map((id) => ctx.assets.find((a) => a.id === id)).filter(Boolean).map((a) => ({ id: a.id, file: a.filename, origin: a.origin, origin_ref: a.origin_ref, commercial_ok: !!a.commercial_ok, people: !!a.contains_people, release: !!a.release_on_file, sha256: a.sha256.slice(0, 12) })),
  };
}

function rotateAssets(ids, assets, kind) {
  const want = (a) => (kind === 'video' ? a.kind === 'video' : a.kind === 'image');
  // Each selected asset is swapped for the next one belonging to the SAME item (pairs keep one photo per item).
  return ids.map((id, i) => {
    const cur = assets.find((a) => a.id === id);
    if (!cur || (i > 0 && kind !== 'image')) return id;
    const pool = assets.filter((a) => want(a) && a._item === cur._item);
    if (pool.length <= 1) return id;
    return pool[(pool.findIndex((a) => a.id === id) + 1) % pool.length].id;
  });
}

export { enqueueFailure };
