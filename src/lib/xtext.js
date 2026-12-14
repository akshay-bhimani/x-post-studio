// X-compatible text measurement (official twitter-text v3 weighted counting) and URL/UTM helpers.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const twttr = require('twitter-text');

export const X_LIMITS = {
  maxWeightedLength: twttr.configs?.defaults?.maxWeightedTweetLength ?? 280,
  transformedURLLength: twttr.configs?.defaults?.transformedURLLength ?? 23,
  altTextMax: 1000,
};

/** Weighted length per twitter-text v3: URLs count as 23, CJK / emoji weigh 2, most Latin text 1. */
export function measure(text) {
  const t = String(text ?? '').normalize('NFC');
  const r = twttr.parseTweet(t);
  return {
    weightedLength: r.weightedLength,
    valid: r.valid && t.trim().length > 0,
    remaining: X_LIMITS.maxWeightedLength - r.weightedLength,
    max: X_LIMITS.maxWeightedLength,
  };
}

export function extractUrls(text) {
  return twttr.extractUrlsWithIndices(String(text ?? ''), { extractUrlsWithoutProtocol: true }).map((u) => u.url);
}

export function extractHashtags(text) {
  return twttr.extractHashtags(String(text ?? '')).map((h) => h.toLowerCase());
}

export function extractMentions(text) {
  return twttr.extractMentions(String(text ?? '')).map((m) => m.toLowerCase());
}

export function hostOf(u) {
  try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

export function isApprovedDestination(url, approvedHosts) {
  const h = hostOf(url);
  if (!h) return false;
  return approvedHosts.some((a) => { const ah = String(a).toLowerCase().replace(/^www\./, ''); return h === ah || h.endsWith('.' + ah); });
}

export function addUtm(url, { source = 'x', medium = 'social', campaign = '', content = '' } = {}) {
  try {
    const u = new URL(url);
    if (!u.searchParams.has('utm_source')) u.searchParams.set('utm_source', source);
    if (!u.searchParams.has('utm_medium')) u.searchParams.set('utm_medium', medium);
    if (campaign && !u.searchParams.has('utm_campaign')) u.searchParams.set('utm_campaign', campaign);
    if (content && !u.searchParams.has('utm_content')) u.searchParams.set('utm_content', content);
    return u.toString();
  } catch { return url; }
}

/** Validate one publishable text field (caption, first reply). */
export function validatePostText(text, label = 'Caption') {
  const issues = [];
  const m = measure(text);
  if (!String(text ?? '').trim()) issues.push(`${label} is empty`);
  if (m.weightedLength > m.max) issues.push(`${label} is ${m.weightedLength}/${m.max} weighted characters`);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f​-‏‪-‮⁦-⁩]/.test(text ?? '')) issues.push(`${label} contains control or hidden direction characters`);
  return { ...m, issues };
}

export function validateAltText(text) {
  const issues = [];
  const n = [...String(text ?? '')].length;
  if (!String(text ?? '').trim()) issues.push('Alt text is empty');
  if (n > X_LIMITS.altTextMax) issues.push(`Alt text is ${n}/${X_LIMITS.altTextMax} characters`);
  return { length: n, max: X_LIMITS.altTextMax, issues };
}
