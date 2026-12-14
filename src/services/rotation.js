// Persisted round-robin rotation in catalog order with reservations, blocked items and recorded exceptions.
// Cycles alternate (when combo posts are enabled): a SINGLE cycle (A, B, C, D …) then a COMBO cycle that pairs
// consecutive RELEVANT items (A+B, C+D …); an item with no relevant partner gets a single post in that cycle.
// Coverage advances ONLY when a scheduled draft becomes Ready (inside the same transaction as that commit).
import { q, j } from '../db.js';
import { config } from '../config.js';
import { clock } from '../lib/util.js';
import { tokens } from '../lib/similarity.js';
import { usableAssetsForItem } from './media.js';

function cycleRow(brandId) {
  return q.get('SELECT * FROM rotation_cycles WHERE brand_id = ? ORDER BY cycle DESC LIMIT 1', brandId);
}

function startCycle(brand, cycle) {
  const mode = brand.options.combo_posts && cycle % 2 === 0 ? 'combo' : 'single';
  q.run('INSERT OR IGNORE INTO rotation_cycles (brand_id, cycle, started_at, mode) VALUES (?, ?, ?, ?)', brand.id, cycle, clock.iso(), mode);
  return { cycle, mode: q.get('SELECT mode FROM rotation_cycles WHERE brand_id = ? AND cycle = ?', brand.id, cycle).mode };
}

export function currentCycle(brandId) {
  const r = cycleRow(brandId);
  if (r) return r.cycle;
  q.run("INSERT OR IGNORE INTO rotation_cycles (brand_id, cycle, started_at, mode) VALUES (?, 1, ?, 'single')", brandId, clock.iso());
  return 1;
}

export function expireReservations(now = clock.now()) {
  const expired = q.all("SELECT * FROM reservations WHERE status = 'pending' AND expires_at <= ?", now.toISOString());
  for (const r of expired) {
    q.run("UPDATE reservations SET status = 'released', reason = 'Expired awaiting review' WHERE id = ?", r.id);
    q.run("UPDATE drafts SET status = 'Expired', updated_at = ? WHERE id = ? AND status = 'Needs review'", now.toISOString(), r.draft_id);
  }
  return expired.length;
}

/** Eligibility of every approved catalog item, in catalog order, with reasons for any block. */
export function eligibility(brand) {
  const items = q.all("SELECT * FROM items WHERE brand_id = ? AND status = 'approved' AND manual_only = 0 ORDER BY position, id", brand.id);
  const exclusions = (brand.prefs.product_exclusions || []).map((s) => String(s).toLowerCase());
  return items.map((it) => {
    const reasons = [];
    if (it.excluded || exclusions.includes(it.ext_id.toLowerCase()) || exclusions.includes(it.name.toLowerCase())) reasons.push('Excluded in editorial preferences');
    const ev = q.get("SELECT COUNT(*) n FROM evidence WHERE item_id = ? AND status = 'approved'", it.id).n;
    if (!ev) reasons.push('No approved evidence or copy for this item');
    const stale = q.get("SELECT COUNT(*) n FROM evidence WHERE item_id = ? AND status IN ('stale','conflict')", it.id).n;
    if (stale && !ev) reasons.push(`${stale} evidence row(s) stale or conflicting — re-review needed`);
    const media = usableAssetsForItem(it.id);
    // Topic/blog posts may use a generated brand graphic; products and services need real media.
    if (!media.length && it.kind !== 'topic') reasons.push('No confirmed commercial-use media for this item');
    const res = q.get("SELECT * FROM reservations WHERE status = 'pending' AND (item_id = ? OR extra_item_ids LIKE ?)", it.id, `%${it.id}%`);
    if (res && (res.item_id === it.id || j(res.extra_item_ids, []).includes(it.id))) reasons.push(`Reserved by draft #${res.draft_id} awaiting review`);
    return { item: it, eligible: reasons.length === 0, reasons, mediaCount: media.length, evidenceCount: ev };
  });
}

/** How related two catalog items are (0..1). Shared context tags are the strongest signal. */
export function relevance(a, b) {
  if (!a || !b || a.id === b.id) return 0;
  const ta = j(a.tags, []).map((t) => String(t).toLowerCase());
  const tb = j(b.tags, []).map((t) => String(t).toLowerCase());
  const shared = ta.filter((t) => tb.includes(t));
  if (shared.length) return Math.min(1, 0.6 + 0.2 * shared.length);
  const words = (it) => new Set(tokens(`${it.name} ${j(it.features, []).join(' ')} ${it.audience || ''}`).filter((w) => w.length > 3));
  const wa = words(a); const wb = words(b);
  const inter = [...wa].filter((w) => wb.has(w)).length;
  const score = inter / Math.max(1, Math.min(wa.size, wb.size));
  return a.kind === b.kind ? score : score * 0.5;
}
export const PAIR_THRESHOLD = 0.35;

/**
 * Choose the next subject. Returns { item, partner, cycle, mode, blocked, exception, dueOrder, pairReason }.
 * Exceptions (only when enabled): a priority item with a strong, verified, time-sensitive signal.
 */
export function pickNext(brand, { signalsFor = () => ({ used: [] }), exceptionsAllowed = brand.options.rotation_exceptions } = {}) {
  let { cycle, mode } = cycleRow(brand.id) || startCycle(brand, 1);
  const elig = eligibility(brand);
  const covered = new Set(q.all('SELECT item_id FROM rotation_coverage WHERE brand_id = ? AND cycle = ?', brand.id, cycle).map((r) => r.item_id));
  const blocked = elig.filter((e) => !e.eligible).map((e) => ({ item_id: e.item.id, name: e.item.name, reasons: e.reasons, due: !covered.has(e.item.id) }));
  let due = elig.filter((e) => e.eligible && !covered.has(e.item.id));
  const waiting = q.all("SELECT r.draft_id, i.name FROM reservations r JOIN items i ON i.id = r.item_id WHERE r.brand_id = ? AND r.cycle = ? AND r.status = 'pending'", brand.id, cycle);
  if (!due.length && waiting.length) {
    // Don't start the next round while this round still has a post awaiting review: finish the round first.
    const needed = waiting.map((w) => ({ item_id: null, name: w.name, reasons: [`Draft #${w.draft_id} is waiting for your review — approve or reject it to continue the rotation`], due: true }));
    return { item: null, cycle, mode, blocked, reason: 'Waiting for review', needed };
  }
  if (!due.length && elig.some((e) => e.eligible)) {
    // Every eligible item covered → next cycle. Blocked items never covered remain due there.
    ({ cycle, mode } = startCycle(brand, cycle + 1));
    due = elig.filter((e) => e.eligible);
  }
  if (!due.length) return { item: null, cycle, mode, blocked, reason: 'Every catalog item is blocked', needed: blocked };
  let choice = due[0];
  let exception = null;
  if (exceptionsAllowed) {
    const candidates = elig.filter((e) => e.eligible && e.item.priority > 0 && e.item.id !== choice.item.id);
    for (const c of candidates.sort((a, b) => b.item.priority - a.item.priority)) {
      const strong = signalsFor(c.item).used.filter((s) => s.hoursLeft <= 72);
      if (strong.length) {
        exception = { item_id: c.item.id, deferred_item_id: choice.item.id, reason: `Priority item with time-sensitive signal: ${strong[0].title} (expires in ${strong[0].hoursLeft}h); ${choice.item.name} stays first due` };
        choice = c;
        break;
      }
    }
  }
  let partner = null; let pairReason = null;
  if (mode === 'combo' && !exception) {
    // Pair with the first remaining due item that is genuinely relevant (A+B, then C+D …).
    for (const cand of due.filter((d) => d.item.id !== choice.item.id)) {
      const r = relevance(choice.item, cand.item);
      if (r >= PAIR_THRESHOLD) { partner = cand.item; pairReason = `Paired with ${cand.item.name}: relevance ${r.toFixed(2)}${j(choice.item.tags, []).some((t) => j(cand.item.tags, []).includes(t)) ? ` (shared need: ${j(choice.item.tags, []).filter((t) => j(cand.item.tags, []).includes(t)).join(', ')})` : ''}`; break; }
    }
    if (!partner) pairReason = `No relevant partner for ${choice.item.name} in this combo round — single post instead`;
  }
  return { item: choice.item, partner, pairReason, cycle, mode, blocked, exception, dueOrder: due.map((d) => d.item.ext_id) };
}

export function reserve(brandId, itemId, draftId, cycle, reason, extraIds = []) {
  const exp = new Date(clock.now().getTime() + config.reservationTtlHours * 3600000).toISOString();
  q.run('INSERT INTO reservations (brand_id, item_id, draft_id, cycle, status, reason, created_at, expires_at, extra_item_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    brandId, itemId, draftId, cycle, 'pending', reason || null, clock.iso(), exp, JSON.stringify(extraIds));
}

/** Must be called inside the transaction that marks the scheduled draft Ready. Covers every item in the post. */
export function commitCoverage(draft, cycleHint, exceptionReason = null) {
  const res = q.get("SELECT * FROM reservations WHERE draft_id = ? AND status = 'pending'", draft.id);
  const cycle = res?.cycle || cycleHint || currentCycle(draft.brand_id);
  const ids = [draft.item_id, ...j(draft.extra_item_ids, [])].filter(Boolean);
  for (const id of ids) {
    q.run('INSERT OR IGNORE INTO rotation_coverage (brand_id, cycle, item_id, draft_id, covered_at, exception_reason) VALUES (?, ?, ?, ?, ?, ?)',
      draft.brand_id, cycle, id, draft.id, clock.iso(), exceptionReason);
  }
  if (res) q.run("UPDATE reservations SET status = 'consumed' WHERE id = ?", res.id);
  q.run('UPDATE drafts SET counts_for_rotation = 1 WHERE id = ?', draft.id);
}

export function releaseReservation(draftId, reason) {
  q.run("UPDATE reservations SET status = 'released', reason = ? WHERE draft_id = ? AND status = 'pending'", reason, draftId);
}

export function rotationReport(brand) {
  const row = cycleRow(brand.id);
  const cycle = row?.cycle || 1;
  const covered = q.all('SELECT rc.*, i.name, i.ext_id FROM rotation_coverage rc JOIN items i ON i.id = rc.item_id WHERE rc.brand_id = ? AND rc.cycle = ? ORDER BY rc.covered_at', brand.id, cycle);
  return { cycle, mode: row?.mode || 'single', covered, eligibility: eligibility(brand).map((e) => ({ ...e, covered: covered.some((c) => c.item_id === e.item.id) })) };
}

export { j };
