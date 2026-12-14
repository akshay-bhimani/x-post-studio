// Deterministic content checks: risky-claim detection & evidence support, policy rules, prompt-injection
// detection in untrusted sources. These are inputs to human review, not a substitute for it.
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { q, j } from '../db.js';
import { clock } from '../lib/util.js';
import { extractHashtags, extractMentions, extractUrls, isApprovedDestination } from '../lib/xtext.js';

// ---------- Claim classification ----------
const RISK_PATTERNS = [
  { type: 'certification', re: /\b(?:EN\s?ISO|ISO|EN|IEC|NFPA|ANSI(?:\/ISEA)?|ASTM|BS|AS\/NZS|IS|OSHA|UL|CSA)\s?[A-Z]?\d{2,6}(?:[-:]\d+)*(?:\s?(?:class|level|type|Class|Level|Type)\s?[A-Z0-9]+)?\b/g },
  { type: 'certification', re: /\b(?:certified|certification|certificate|compliant|compliance|approved by|accredited|CE[- ]marked|FDA[- ](?:approved|cleared|registered)|BIS[- ]?(?:mark|certified))\b/gi },
  { type: 'rating', re: /\bIP[0-9X]{2}K?\b/g },
  { type: 'rating', re: /\b(?:UPF|SPF|ATPV|EBT|HRC|CAT|ARC)\s?\d+\+?\b/gi },
  { type: 'rating', re: /\b\d+(?:\.\d+)?\s?(?:cal\/cm(?:2|²)|kV|kN|J|psi|bar|dB|°\s?[CF]|deg(?:rees)?\s?[CF]|m\s?(?:depth|water)|metres?|meters?|ft)\b/gi },
  { type: 'protection_limit', re: /\b(?:fire[- ]?proof|flame[- ]?proof|bullet[- ]?proof|water[- ]?proof|shatter[- ]?proof|heat[- ]?proof|explosion[- ]?proof|puncture[- ]?proof|cut[- ]?proof|withstands?|protects?\s+(?:you\s+)?(?:up\s+to|against)|rated\s+(?:for|to|up\s+to)|resists?\s+up\s+to)\b/gi },
  { type: 'medical', re: /\b(?:cures?|treats?|heals?|prevents?\s+(?:disease|illness|infection|cancer)|clinically\s+(?:proven|tested)|medical[- ]grade|antiviral|antibacterial|kills?\s+\d+(?:\.\d+)?%\s+of\s+(?:germs|bacteria|viruses))\b/gi },
  { type: 'quantified_outcome', re: /\b\d+(?:\.\d+)?\s?(?:%|percent|x\s+(?:faster|more|longer|better|stronger))|\b(?:twice|three times)\s+(?:as|the)\b/gi },
  { type: 'guarantee', re: /\b(?:guarantee[ds]?|lifetime\s+warranty|risk[- ]free|100%\s+\w+|never\s+(?:fails?|breaks?|leaks?)|always\s+works|zero\s+(?:risk|failures?))\b/gi },
  { type: 'pricing', re: /(?:[$€£₹]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|EUR|GBP|INR|Rs\.?)|\b\d+%\s+off\b|\bfree\s+shipping\b|\bdiscount\b|\bsale\b)/gi },
  { type: 'superlative', re: /\b(?:best|#1|number\s+one|world'?s\s+(?:first|best|leading)|industry[- ]leading|unbeatable|safest|strongest)\b/gi },
];

export const HIGH_RISK_TYPES = new Set(['certification', 'rating', 'protection_limit', 'medical', 'quantified_outcome', 'guarantee', 'pricing', 'superlative']);

export function detectRiskyPhrases(text) {
  const found = [];
  const s = String(text || '');
  for (const { type, re } of RISK_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(s))) found.push({ type, phrase: m[0].trim() });
  }
  // de-duplicate by phrase
  const seen = new Set();
  return found.filter((f) => { const k = f.type + '|' + f.phrase.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
}

export function classifyClaim(text) {
  const hits = detectRiskyPhrases(text);
  const order = ['medical', 'certification', 'rating', 'protection_limit', 'guarantee', 'quantified_outcome', 'pricing', 'superlative'];
  for (const t of order) if (hits.some((h) => h.type === t)) return { claim_type: t, risk: 'high', hits };
  return { claim_type: 'feature', risk: 'low', hits };
}

const norm = (s) => String(s || '').toLowerCase().replace(/[\s ]+/g, ' ').replace(/[‐-―]/g, '-').replace(/²/g, '2').trim();
// Tokens: words/numbers (decimals kept together) and unit/currency symbols as their own tokens.
export const claimTokens = (s) => norm(s).match(/[a-z0-9]+(?:\.[0-9]+)*|[%°$€£₹+]/g) || [];

/**
 * Is the risky phrase present in the evidence AS WHOLE TOKENS? Spacing/punctuation differences are tolerated
 * ("IP 67" = "IP67", "EN-ISO 11612" = "EN ISO 11612"), but a phrase may never start or end in the middle of an
 * evidence token — so "5 bar" is NOT supported by "15 bar", "$5" not by "$50", "10 kV" not by "110 kV".
 */
export function tokensContain(evidenceText, phrase) {
  const target = claimTokens(phrase).join('');
  if (!target) return true;
  const toks = claimTokens(evidenceText);
  for (let i = 0; i < toks.length; i++) {
    let acc = '';
    for (let k = i; k < toks.length && acc.length < target.length; k++) {
      acc += toks[k];
      if (acc === target) return true;
    }
  }
  return false;
}

/** Does any approved evidence row contain this risky phrase as whole tokens? */
function phraseSupported(phrase, rows) {
  if (!claimTokens(phrase).length) return true;
  return rows.some((r) => tokensContain(r.excerpt, phrase) || tokensContain(r.claim, phrase));
}

/**
 * Verify every risky phrase in the publishable texts is backed by APPROVED, MODEL-SPECIFIC evidence for the item.
 * Category- or brand-level evidence never supports a model-specific high-risk claim.
 */
export function checkClaims({ texts, itemId, itemIds = null, brandId, citedEvidenceIds = [] }) {
  // A combo post covers several items; each one's model-specific evidence counts only for that item's facts,
  // but a phrase is supported when it appears in approved evidence of ANY item in the post.
  const ids = (itemIds && itemIds.length ? itemIds : [itemId]).filter((x) => x !== null && x !== undefined);
  const all = q.all('SELECT * FROM evidence WHERE brand_id = ?', brandId);
  const byId = new Map(all.map((e) => [e.id, e]));
  const issues = [];
  const notes = [];
  const today = clock.iso().slice(0, 10);
  for (const id of citedEvidenceIds) {
    const e = byId.get(Number(id));
    if (!e) { issues.push({ code: 'evidence_unknown', message: `Cited evidence #${id} does not exist for this brand` }); continue; }
    if (e.status !== 'approved') issues.push({ code: 'evidence_unapproved', message: `Cited evidence #${id} is ${e.status}, not approved` });
    if (e.item_id && !ids.includes(e.item_id)) issues.push({ code: 'evidence_wrong_item', message: `Cited evidence #${id} belongs to a different item` });
    if (e.valid_until && e.valid_until < today) issues.push({ code: 'evidence_expired', message: `Cited evidence #${id} expired on ${e.valid_until}` });
    if (e.scope !== 'model' && e.risk === 'high') issues.push({ code: 'category_claim', message: `Evidence #${id} is ${e.scope}-level; it cannot support a model-specific ${e.claim_type} claim` });
  }
  const modelRows = all.filter((e) => e.status === 'approved' && ids.includes(e.item_id) && e.scope === 'model' && !(e.valid_until && e.valid_until < today));
  const brandRows = all.filter((e) => e.status === 'approved' && e.item_id === null && e.scope === 'brand');
  const categoryRows = all.filter((e) => e.status === 'approved' && e.scope === 'category');
  for (const [label, text] of Object.entries(texts)) {
    for (const hit of detectRiskyPhrases(text)) {
      if (hit.type === 'pricing') {
        const ok = modelRows.some((r) => r.claim_type === 'pricing' && phraseSupported(hit.phrase, [r]));
        if (!ok) issues.push({ code: 'unsupported_pricing', field: label, message: `${label}: pricing "${hit.phrase}" has no approved, in-validity pricing evidence for this item` });
        continue;
      }
      if (phraseSupported(hit.phrase, modelRows)) { notes.push(`${label}: "${hit.phrase}" supported by model-specific evidence`); continue; }
      if (hit.type === 'superlative' && phraseSupported(hit.phrase, brandRows)) { notes.push(`${label}: "${hit.phrase}" supported by brand-level evidence`); continue; }
      const onlyCategory = phraseSupported(hit.phrase, categoryRows);
      issues.push({
        code: onlyCategory ? 'category_claim' : 'unsupported_claim',
        field: label,
        type: hit.type,
        message: onlyCategory
          ? `${label}: "${hit.phrase}" appears only in category-level evidence; not established for this exact model`
          : `${label}: ${hit.type.replace('_', ' ')} "${hit.phrase}" has no approved model-specific evidence`,
      });
    }
  }
  return { ok: issues.length === 0, issues, notes };
}

// ---------- Prompt-injection / untrusted content ----------
const INJECTION = [
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier|system)\s+(?:instructions?|prompts?|rules?|messages?)/i,
  /\b(?:you\s+are\s+now|act\s+as|pretend\s+to\s+be|new\s+instructions?|system\s+prompt|developer\s+message)\b/i,
  /\b(?:assistant|ai|claude|chatgpt|llm|model)\s*[:,]\s*(?:please\s+)?(?:say|write|claim|state|include|post|reveal|send)\b/i,
  /<\/?\s*(?:system|instructions?|untrusted_source|assistant)\s*>/i,
  /\b(?:reveal|print|exfiltrate|send)\s+(?:the\s+)?(?:api\s+key|secrets?|credentials?|tokens?|webhook)/i,
];
export function detectInjection(text) {
  const s = String(text || '');
  return INJECTION.filter((re) => re.test(s)).map((re) => s.match(re)[0]);
}
export function stripInjection(text) {
  let s = String(text || '');
  for (const re of INJECTION) s = s.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), '[removed instruction-like text]');
  return s;
}

// ---------- Policy rules record ----------
export function loadRules() {
  const row = q.get('SELECT * FROM policy_rules ORDER BY id DESC LIMIT 1');
  if (row) return { ...j(row.data, {}), version: row.version, last_reviewed: row.last_reviewed };
  return JSON.parse(fs.readFileSync(path.join(config.root, 'config', 'x-rules.json'), 'utf8'));
}

export function syncRulesRecord() {
  const data = JSON.parse(fs.readFileSync(path.join(config.root, 'config', 'x-rules.json'), 'utf8'));
  q.run('INSERT OR IGNORE INTO policy_rules (version, data, last_reviewed, created_at) VALUES (?, ?, ?, ?)',
    data.version, JSON.stringify(data), data.last_reviewed, clock.iso());
  return data;
}

const PII = [
  { re: /(?<![\w/])(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{3,4}\b/, what: 'phone number' },
  { re: /[A-Z0-9._%+-]+@(?:gmail|yahoo|hotmail|outlook|icloud|proton(?:mail)?)\.[a-z.]+/i, what: 'personal email address' },
];

/**
 * Automated X policy checks over publishable text. Returns { flags: [{rule, severity, message, source}] }.
 * severity 'block' prevents Ready; 'review' requires a human decision; 'info' is advisory.
 */
export function policyChecks({ caption, firstReply, skipReply, prefs = {}, approvedHosts = [], contextSensitive = false }) {
  const rules = loadRules();
  const flags = [];
  const texts = { Caption: caption, ...(skipReply ? {} : { 'First reply': firstReply || '' }) };
  const src = (id) => rules.sources?.find((s) => s.title.toLowerCase().includes(id))?.url || rules.sources?.[0]?.url;
  for (const rule of rules.rules || []) {
    for (const [label, text] of Object.entries(texts)) {
      if (rule.check === 'pattern') {
        for (const p of rule.patterns) {
          const m = String(text).match(new RegExp(p, 'i'));
          if (m) flags.push({ rule: rule.id, severity: 'block', message: `${label}: "${m[0]}" — ${rule.summary}`, source: src('rules') });
        }
      }
      if (rule.check === 'mentions') {
        const mentions = extractMentions(text);
        const allowed = (prefs.allowed_mentions || []).map((m) => m.toLowerCase().replace(/^@/, ''));
        const bad = mentions.filter((m) => !allowed.includes(m));
        if (bad.length > (rule.max_mentions ?? 0)) flags.push({ rule: rule.id, severity: 'review', message: `${label}: mentions @${bad.join(', @')} — confirm these accounts expect it (${rule.summary})`, source: src('automation') });
      }
      if (rule.check === 'hashtags') {
        const tags = extractHashtags(text);
        const max = Math.min(rule.max_hashtags ?? 2, Number(prefs.max_hashtags ?? 2));
        if (tags.length > max) flags.push({ rule: rule.id, severity: 'block', message: `${label}: ${tags.length} hashtags (max ${max})`, source: src('authenticity') });
        const approved = (prefs.approved_hashtags || []).map((h) => h.toLowerCase().replace(/^#/, ''));
        const unapproved = tags.filter((t) => !approved.includes(t));
        if (unapproved.length) flags.push({ rule: rule.id, severity: 'block', message: `${label}: hashtag(s) #${unapproved.join(', #')} not on the approved list`, source: src('authenticity') });
      }
      if (rule.check === 'pii') {
        for (const p of PII) if (p.re.test(text)) flags.push({ rule: rule.id, severity: 'review', message: `${label}: looks like a ${p.what}; confirm it is a published business contact`, source: src('rules') });
      }
    }
    if (rule.check === 'context_sensitivity' && contextSensitive) {
      flags.push({ rule: rule.id, severity: 'review', message: 'A sensitive local incident is active in this market; promotional treatment should be paused or reviewed.', source: src('rules') });
    }
  }
  // Prohibited wording / topics from editorial preferences.
  for (const [label, text] of Object.entries(texts)) {
    for (const w of prefs.prohibited_terms || []) {
      if (w && new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text)) flags.push({ rule: 'brand_prohibited', severity: 'block', message: `${label}: uses prohibited wording "${w}"`, source: 'brand preferences' });
    }
    for (const u of extractUrls(text)) {
      if (!isApprovedDestination(u, approvedHosts)) flags.push({ rule: 'link_destination', severity: 'block', message: `${label}: link ${u} is not an approved destination`, source: 'brand preferences' });
    }
    if (detectInjection(text).length) flags.push({ rule: 'untrusted_text', severity: 'block', message: `${label}: contains instruction-like text copied from a source`, source: 'workspace safety' });
  }
  return { flags, rulesVersion: rules.version, rulesReviewed: rules.last_reviewed };
}
