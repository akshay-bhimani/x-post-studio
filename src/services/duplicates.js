// Duplicate / near-duplicate detection against published history, imported history, active drafts and used media.
import { q, j } from '../db.js';
import { normalizeText, shingles, jaccard, cosine, hamming } from '../lib/similarity.js';

export const DEFAULT_THRESHOLDS = { jaccard: 0.45, cosine: 0.72, cosineSameItem: 0.65, dhash: 8, angleLookbackDays: 60, mediaLookbackDays: 45 };

/**
 * candidate: { brandId, draftId?, itemId, angle, caption, firstReply, evidenceIds:[], assetHashes:[], outputDhash? }
 * Returns { duplicate, reasons:[{code,message,against}], scores:[...] }.
 * CTA / footer / URL / hashtag boilerplate is stripped before comparison so reusable sign-offs never trigger a match.
 */
export function checkDuplicates(c, { thresholds = {}, boilerplate = [], now = new Date() } = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const reasons = []; const scores = [];
  // Shared names (the item itself) and reusable CTA/footer language are removed before comparing meaning.
  const strip = { stripPhrases: [...boilerplate, ...(c.itemNames || [])].sort((a, b) => String(b).length - String(a).length) };
  const candText = normalizeText(`${c.caption}`, strip);
  const candSh = shingles(candText);
  const others = [];
  for (const h of q.all("SELECT post_id, text, url, posted_at, item_id, angle, media_hashes, source FROM history_posts WHERE brand_id = ? AND text <> ''", c.brandId)) {
    others.push({ label: `post ${h.url || h.post_id}`, text: h.text, item_id: h.item_id, angle: h.angle, at: h.posted_at, media: j(h.media_hashes, []), evidence: [] });
  }
  for (const d of q.all(`SELECT d.id, d.item_id, d.angle, d.created_at, r.caption, r.media, r.plan FROM drafts d
      JOIN draft_revisions r ON r.draft_id = d.id AND r.rev = d.current_rev
      WHERE d.brand_id = ? AND d.status IN ('Needs review','Ready','Published manually') AND d.id <> ?`, c.brandId, c.draftId || -1)) {
    const media = j(d.media, {});
    const plan = j(d.plan, {});
    others.push({ label: `draft #${d.id}`, text: d.caption, item_id: d.item_id, angle: d.angle, at: d.created_at,
      media: [...(media.source_hashes || []), ...(media.primary?.sha256 ? [media.primary.sha256] : [])], dhash: media.primary?.dhash, evidence: plan.evidence_ids || [] });
  }
  const ageDays = (at) => (at ? (now.getTime() - Date.parse(at)) / 86400000 : 9999);
  for (const o of others) {
    const oText = normalizeText(o.text, strip);
    if (!oText) continue;
    const jac = jaccard(candSh, shingles(oText));
    const cos = cosine(candText, oText);
    const sameItem = o.item_id && o.item_id === c.itemId;
    scores.push({ against: o.label, jaccard: +jac.toFixed(3), cosine: +cos.toFixed(3), sameItem: !!sameItem });
    if (oText === candText) reasons.push({ code: 'exact', message: `Exact normalized match with ${o.label}`, against: o.label });
    else if (jac >= t.jaccard) reasons.push({ code: 'near_wording', message: `Near-duplicate wording (shingle overlap ${jac.toFixed(2)}) with ${o.label}`, against: o.label });
    else if (cos >= t.cosine || (sameItem && cos >= t.cosineSameItem)) reasons.push({ code: 'near_meaning', message: `Same meaning reworded (similarity ${cos.toFixed(2)}${sameItem ? ', same item' : ''}) as ${o.label}`, against: o.label });
    if (sameItem && o.angle && o.angle === c.angle && ageDays(o.at) <= t.angleLookbackDays) {
      reasons.push({ code: 'item_angle', message: `Same item and angle (${c.angle}) used ${Math.round(ageDays(o.at))} day(s) ago in ${o.label}`, against: o.label });
    }
    const ev = (c.evidenceIds || []).map(String).sort().join(',');
    if (sameItem && ev && ev === (o.evidence || []).map(String).sort().join(',') && o.angle === c.angle) {
      reasons.push({ code: 'item_angle_claims', message: `Same item/angle/claim combination as ${o.label}`, against: o.label });
    }
    if (ageDays(o.at) <= t.mediaLookbackDays) {
      const reused = (c.assetHashes || []).filter((h) => o.media.includes(h));
      if (reused.length && sameItem) reasons.push({ code: 'media_reuse', message: `Re-uses ${reused.length} source asset(s)/clip(s) from ${o.label}`, against: o.label, soft: true });
      if (c.outputDhash && o.dhash && hamming(c.outputDhash, o.dhash) <= t.dhash) reasons.push({ code: 'visual_similar', message: `Rendered visual is near-identical to ${o.label} (dHash distance ${hamming(c.outputDhash, o.dhash)})`, against: o.label, soft: true });
    }
  }
  // Media reuse / visual similarity alone are soft signals (a product may only have a few photos);
  // combined with repeated wording, meaning or angle they make a hard duplicate.
  const hard = reasons.filter((r) => !r.soft);
  const softMedia = reasons.filter((r) => r.soft);
  const duplicate = hard.length > 0;
  if (duplicate && softMedia.length) hard.push({ code: 'paraphrase_same_imagery', message: 'Paraphrase of an earlier post reusing the same imagery', against: softMedia[0].against });
  return { duplicate, reasons: [...hard, ...softMedia], scores: scores.sort((a, b) => b.cosine - a.cosine).slice(0, 5) };
}
