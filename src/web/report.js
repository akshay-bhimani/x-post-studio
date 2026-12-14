// Coverage, consistency and performance reporting (missing metrics are reported as n/a, never zero).
import { q, j } from '../db.js';

export function reportFor(brand) {
  const slots = q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND kind = 'scheduled'", brand.id).n;
  const missed = q.get("SELECT COUNT(*) n FROM jobs WHERE brand_id = ? AND kind = 'scheduled' AND status = 'missed'", brand.id).n;
  const ready = q.get("SELECT COUNT(*) n FROM drafts WHERE brand_id = ? AND status IN ('Ready','Published manually')", brand.id).n;
  const published = q.get("SELECT COUNT(*) n FROM drafts WHERE brand_id = ? AND status = 'Published manually'", brand.id).n;
  const dates = q.all("SELECT published_at FROM drafts WHERE brand_id = ? AND published_at IS NOT NULL ORDER BY published_at", brand.id).map((r) => Date.parse(r.published_at));
  const gaps = dates.slice(1).map((d, i) => (d - dates[i]) / 86400000).sort((a, b) => a - b);
  const medianGap = gaps.length ? +gaps[Math.floor(gaps.length / 2)].toFixed(1) : null;
  const metrics = Object.fromEntries(['impressions', 'replies', 'clicks', 'likes', 'reposts'].map((k) => [k, { sum: 0, count: 0 }]));
  const angles = {};
  for (const p of q.all("SELECT metrics, angle FROM history_posts WHERE brand_id = ? AND source = 'published_draft' OR (brand_id = ? AND draft_id IS NOT NULL)", brand.id, brand.id)) {
    const m = j(p.metrics, {});
    for (const k of Object.keys(metrics)) if (m[k] !== undefined) { metrics[k].sum += m[k]; metrics[k].count += 1; }
    if (p.angle) {
      angles[p.angle] ||= { n: 0, rates: [] };
      angles[p.angle].n += 1;
      if (m.impressions !== undefined && m.impressions > 0) angles[p.angle].rates.push(((m.likes ?? 0) + (m.replies ?? 0) + (m.reposts ?? 0) + (m.clicks ?? 0)) / m.impressions);
    }
  }
  const byItem = q.all(`SELECT i.name, COUNT(d.id) drafts, SUM(d.status IN ('Ready','Published manually')) ready, SUM(d.status = 'Published manually') published,
      GROUP_CONCAT(DISTINCT d.angle) angles, MAX(d.published_at) last FROM items i LEFT JOIN drafts d ON d.item_id = i.id WHERE i.brand_id = ? GROUP BY i.id ORDER BY i.position`, brand.id);
  return {
    slots, missed, ready, published, medianGap, metrics, byItem,
    angles: Object.entries(angles).map(([angle, v]) => ({ angle, n: v.n, rate: v.rates.length ? v.rates.reduce((a, b) => a + b, 0) / v.rates.length : null })),
  };
}
