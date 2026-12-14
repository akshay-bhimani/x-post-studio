// Page bodies. Every value interpolated through html`` is escaped.
import { html, raw, badge, csrfField } from './html.js';
import { ANGLE_LABELS } from '../services/planner.js';
import { measure } from '../lib/xtext.js';
import { CALENDARS } from '../services/festivals.js';
const TYPE_LABEL = { single: 'Product/service', combo: 'Combo (pair)', festival: 'Festival', topic: 'Topic' };

const fmt = (iso) => (iso ? String(iso).replace('T', ' ').slice(0, 16) + ' UTC' : '—');
const json = (v) => JSON.stringify(v, null, 2);
const form = (req, action, inner, { cls = '', confirm = null, multipart = false } = {}) => html`<form method="post" action="${action}" class="${cls}" ${confirm ? raw(`data-confirm="${String(confirm).replace(/"/g, '&quot;')}"`) : ''} ${multipart ? raw('enctype="multipart/form-data"') : ''}>${csrfField(req)}${inner}</form>`;
const btn = (label, cls = '') => html`<button class="${cls}">${label}</button>`;
const input = (name, label, value = '', { type = 'text', hint = '', ph = '', req: required = false } = {}) => html`<label for="f-${name}">${label}</label><input id="f-${name}" type="${type}" name="${name}" value="${value ?? ''}" placeholder="${ph}" ${required ? raw('required') : ''}>${hint ? html`<div class="hint">${hint}</div>` : ''}`;
const area = (name, label, value = '', { hint = '', ph = '' } = {}) => html`<label for="f-${name}">${label}</label><textarea id="f-${name}" name="${name}" placeholder="${ph}">${value ?? ''}</textarea>${hint ? html`<div class="hint">${hint}</div>` : ''}`;
const check = (name, label, on) => html`<label class="chk"><input type="checkbox" name="${name}" value="1" ${on ? raw('checked') : ''}> ${label}</label>`;
const list = (a) => (Array.isArray(a) ? a.join(', ') : a || '');
const mark = (ok, required = true) => html`<span class="mark ${ok ? 'ok' : required ? 'bad' : 'warn'}" aria-label="${ok ? 'done' : 'to do'}">${ok ? '✓' : required ? '✗' : '–'}</span>`;

export function loginPage(error) {
  return html`<div class="card" style="max-width:420px;margin:40px auto"><h1>Sign in</h1>
    ${error ? html`<div class="flash error">${error}</div>` : ''}
    <form method="post" action="/login">${input('username', 'Username', '', { req: true })}${input('password', 'Password', '', { type: 'password', req: true })}<p>${btn('Sign in')}</p></form></div>`;
}

// ---------------- Setup ----------------
// One-time setup form. Every question has a plain-language "why" line and a Required / Optional but helps tag.
// Dropdowns offer common answers plus "Other…", which reveals a free-text box.
const need = (k) => (k === 'req' ? html` <span class="tag req">Required</span>` : k === 'opt' ? html` <span class="tag opt">Optional but helps</span>` : '');
const why = (t) => (t ? html`<div class="why">${t}</div>` : '');
const field = (name, label, value, { type = 'text', ph = '', req: k = 'opt', why: w = '' } = {}) => html`<div class="q"><label for="f-${name}">${label}${need(k)}</label>${why(w)}<input id="f-${name}" type="${type}" name="${name}" value="${value ?? ''}" placeholder="${ph}" ${k === 'req' ? raw('required') : ''}></div>`;
const choice = (name, label, options, value, { req: k = 'opt', why: w = '', otherPh = 'Type your answer' } = {}) => {
  const opts = options.map((o) => (typeof o === 'string' ? { v: o, l: o } : o));
  const v = value ?? '';
  const isOther = v !== '' && !opts.some((o) => o.v === v);
  return html`<div class="q"><label for="f-${name}">${label}${need(k)}</label>${why(w)}
    <select id="f-${name}" name="${name}" data-other="o-${name}" ${k === 'req' ? raw('required') : ''}><option value="">Choose…</option>${opts.map((o) => html`<option value="${o.v}" ${o.v === v ? raw('selected') : ''}>${o.l}</option>`)}<option value="__other" ${isOther ? raw('selected') : ''}>Other…</option></select>
    <input id="o-${name}" class="other" type="text" name="${name}_other" value="${isOther ? v : ''}" placeholder="${otherPh}" aria-label="${label} (other)"></div>`;
};

const INDUSTRIES = ['Retail & e-commerce', 'Fashion & apparel', 'Food & beverage', 'Health & wellness', 'Beauty & personal care', 'Home & furniture', 'Electronics & technology', 'Software & SaaS', 'Industrial & manufacturing', 'Safety & protective equipment', 'Construction & real estate', 'Automotive', 'Travel & hospitality', 'Education & training', 'Finance & insurance', 'Professional services', 'Marketing & agency', 'Outdoor & sports'];
const AUDIENCES = ['Everyday consumers', 'Small business owners', 'Large companies (B2B buyers)', 'Procurement & purchasing teams', 'Safety & operations managers', 'Parents & families', 'Students & young adults', 'Professionals & specialists', 'Local customers near our store'];
const LANGUAGES = [{ v: 'en', l: 'English' }, { v: 'hi', l: 'Hindi' }, { v: 'es', l: 'Spanish' }, { v: 'fr', l: 'French' }, { v: 'de', l: 'German' }, { v: 'pt', l: 'Portuguese' }, { v: 'ar', l: 'Arabic' }, { v: 'ja', l: 'Japanese' }];
const VOICES = ['Friendly & simple', 'Professional & expert', 'Plain-spoken & practical', 'Bold & energetic', 'Warm & caring', 'Premium & refined', 'Playful & witty'];
const GOALS = ['More website visits', 'More enquiries & leads', 'More sales', 'Brand awareness', 'Teach customers about our products', 'Build community & engagement'];
const CTAS = ['See the details', 'Learn more', 'Shop now', 'Get a quote', 'Book a call', 'Visit our website', 'Contact us'];
export const TIMEZONES = [
  { v: 'Asia/Kolkata', l: 'India (IST)' }, { v: 'Asia/Dubai', l: 'UAE (Dubai)' }, { v: 'Asia/Riyadh', l: 'Saudi Arabia (Riyadh)' }, { v: 'Asia/Karachi', l: 'Pakistan (Karachi)' },
  { v: 'Asia/Dhaka', l: 'Bangladesh (Dhaka)' }, { v: 'Asia/Singapore', l: 'Singapore' }, { v: 'Asia/Tokyo', l: 'Japan (Tokyo)' }, { v: 'Australia/Sydney', l: 'Australia (Sydney)' },
  { v: 'Europe/London', l: 'UK (London)' }, { v: 'Europe/Berlin', l: 'Central Europe (Berlin, Paris)' }, { v: 'America/New_York', l: 'US Eastern (New York)' },
  { v: 'America/Chicago', l: 'US Central (Chicago)' }, { v: 'America/Denver', l: 'US Mountain (Denver)' }, { v: 'America/Los_Angeles', l: 'US Pacific (Los Angeles)' },
  { v: 'America/Toronto', l: 'Canada (Toronto)' }, { v: 'UTC', l: 'UTC' },
];

export function setupPage(req, d) {
  if (!d.brand) {
    return html`<h1>Setup</h1>
      <div class="onetime"><strong>One-time setup.</strong> Answer these questions once. After that, posts are prepared automatically at the frequency you choose — you just review, copy and post on X.</div>
      <div class="card">${form(req, '/brands', html`${field('name', 'Your brand or company name', '', { req: 'req', why: 'Shown on your posts and greeting cards.' })}<p>${btn('Start setup')}</p>`)}</div>`;
  }
  const { brand: b, readiness, integrations, catalog, assets, style, coverage: cov, schedule, upcoming, chatHint, xHint, sources, evidence, rulesVersion } = d;
  const p = b.profile; const pr = b.prefs; const o = b.options;
  const ck = Object.fromEntries(readiness.checks.map((c) => [c.key, c]));
  const step = (n, title, done, required, intro, inner, open = false) => html`<details class="step" ${open ? raw('open') : ''}><summary>${mark(done, required)} ${n}. ${title}${need(required ? 'req' : 'opt')}</summary>${intro ? html`<p class="why">${intro}</p>` : ''}${inner}</details>`;
  const fmts = pr.format_preferences || ['image', 'video', 'gif'];
  const firstOpen = !ck.identity.ok ? 1 : !ck.logo.ok ? 2 : !ck.catalog.ok || !ck.evidence_media.ok ? 3 : !ck.schedule.ok ? 4 : !ck.history.ok ? 5 : 0;
  return html`<h1>Setup — ${b.name} ${badge(b.status)} ${b.is_demo ? badge('demo') : ''}</h1>
  <div class="onetime"><strong>One-time setup.</strong> Fill this in once. After that, posts are prepared automatically at your chosen frequency — you just review, copy the caption and first reply, download the image or video, and post on X. Each section saves on its own; you can come back any time, pause, resume or run it now.</div>
  <div class="card"><h2 style="margin-top:0">Your checklist</h2>
    ${readiness.checks.map((c) => html`<div class="check">${mark(c.ok, c.required)}<div><strong>${c.label}</strong>${need(c.required ? 'req' : 'opt')}${c.detail ? html`<div class="hint">${c.detail}</div>` : ''}</div></div>`)}
    <div class="row" style="margin-top:12px">
      ${b.status === 'active' ? form(req, `/brands/${b.id}/status`, html`<input type="hidden" name="status" value="paused">${btn('Pause posting', 'sec')}`, { cls: 'inline' })
        : form(req, `/brands/${b.id}/status`, html`<input type="hidden" name="status" value="active">${btn(b.status === 'paused' ? 'Resume posting' : 'Start automatic posting')}`, { cls: 'inline' })}
      ${form(req, `/brands/${b.id}/run`, html`<input type="hidden" name="kind" value="test">${btn('Try a test post', 'sec')}`, { cls: 'inline' })}
      ${form(req, `/brands/${b.id}/run`, html`<input type="hidden" name="kind" value="manual">${btn('Make a post now', 'sec')}`, { cls: 'inline' })}
    </div>
    <p class="why">${readiness.canActivate ? 'Everything required is done. "Start automatic posting" turns on your schedule.' : 'Finish the items marked Required to start automatic posting. "Try a test post" works as soon as one product has a fact and a photo.'}</p>
  </div>

  ${step(1, 'About your brand', ck.identity.ok, true, 'Tells us who you are and who you talk to, so every post sounds like you.', form(req, `/brands/${b.id}/profile`, html`<div class="grid">
      <div>${field('name', 'Brand or company name', p.name || b.name, { req: 'req', why: 'Shown on your posts and greeting cards.' })}
        ${field('website', 'Website address', p.website, { type: 'url', ph: 'https://yourbrand.com', why: "We read it once to find your products, facts, photos and colours, so you don't have to type them." })}
        ${choice('industry', 'Industry', INDUSTRIES, p.industry, { req: 'req', why: 'Helps us use the right words and post ideas for your field.', otherPh: 'e.g. Industrial safety clothing' })}
        ${field('offerings', 'What you sell, in one line', p.offerings, { ph: 'e.g. Heat-protective suits and gloves', why: 'Keeps every post on topic.' })}
        ${choice('audience', 'Main customers', AUDIENCES, p.audience, { req: 'req', why: 'Posts are written for these people.', otherPh: 'e.g. Foundry safety managers' })}</div>
      <div>${choice('language', 'Post language', LANGUAGES, p.language || 'en', { req: 'req', why: 'Captions and replies are written in this language.', otherPh: 'e.g. Marathi' })}
        ${choice('timezone', 'Your time zone', TIMEZONES, p.timezone || '', { req: 'req', why: 'So posts are ready at your local time and holidays fall on the right day.', otherPh: 'e.g. Asia/Kathmandu' })}
        ${choice('voice', 'How your brand sounds', VOICES, p.voice, { req: 'req', why: 'Sets the tone of every caption.', otherPh: 'e.g. Calm, safety-first' })}
        ${choice('campaign_goal', 'Main goal of your posts', GOALS, p.campaign_goal, { why: 'Shapes the call to action and what each post pushes for.' })}
        ${choice('cta', 'Button-style words at the end of posts', CTAS, p.cta, { why: 'The short call to action, e.g. "See the details".', otherPh: 'e.g. Request a sample' })}
        ${field('markets', 'Cities or regions you serve', list(p.markets), { ph: 'e.g. Pune, Mumbai', why: 'Lets posts mention local weather or events that matter to your customers.' })}</div></div>
      <div class="q"><label>Holiday and festival greetings${need('opt')}</label>${why('Pick the countries or calendars your customers celebrate. We post a greeting on the day — never on days of mourning — and your product posts carry on after.')}
        <div class="row">${Object.entries(CALENDARS).map(([k, c]) => html`<label class="chk"><input type="checkbox" name="festival_calendars" value="${k}" ${(p.festival_calendars || [p.country]).includes(k) ? raw('checked') : ''}> ${c.label}</label>`)}</div>
        ${d.festivals?.length ? html`<p class="hint" style="margin-top:8px"><strong>Next 60 days:</strong> ${d.festivals.map((f) => html`<span class="badge ${f.willPost ? 'st-ready' : 'st-muted'}">${f.date.slice(5)} ${f.name}${f.solemn ? ' (no greeting)' : ''}${f.tentative ? ' (tentative)' : ''}</span> `)}</p>` : html`<p class="hint">Save to load the calendar. Green = we will post a greeting.</p>`}</div>
      <details class="adv"><summary>Advanced (most people can skip this)</summary>
        ${area('market_geo', 'Map points for local weather (one per line: City | latitude | longitude)', (p.market_geo || []).map((m) => `${m.name} | ${m.lat} | ${m.lon}`).join('\n'), { hint: 'Only used if the server has the weather feature switched on.' })}</details>
      ${d.suggestions?.length ? html`<div class="hint">Found on your site: ${d.suggestions.map((s) => html`<span class="badge st-sched">${s}</span> `)}</div>` : ''}
      <p>${btn('Save')}</p>`), firstOpen === 1)}

  ${step(2, 'Your logo', ck.logo.ok, true, 'Placed small in a corner of every image, with space around it so it always looks clean.', html`
    ${form(req, `/brands/${b.id}/assets/upload`, html`<input type="hidden" name="kind" value="logo"><input type="hidden" name="commercial_ok" value="1">
      <div class="grid"><div class="q"><label for="f-logo">Logo file${need('req')}</label>${why('A transparent PNG or SVG looks best. You can upload a light version too, for dark backgrounds.')}<input id="f-logo" type="file" name="files" accept=".svg,.png,.jpg,.jpeg,.webp" required></div>
      <div>${choice('variant', 'Which version is this?', [{ v: 'primary', l: 'Main logo' }, { v: 'dark', l: 'Dark logo (for light backgrounds)' }, { v: 'light', l: 'White/light logo (for dark backgrounds)' }], 'primary', { why: 'We pick the version that stands out best on each design.' })}</div></div>
      <p>${btn('Upload logo')}</p>`, { multipart: true })}
    ${form(req, `/brands/${b.id}/options`, html`<input type="hidden" name="_keys" value="allow_text_signature">${check('allow_text_signature', 'No logo yet? Use my brand name as text instead', o.allow_text_signature)}${why('Only used until you upload a logo.')}${btn('Save', 'sec')}`)}
    <details class="adv"><summary>Brand colours and fonts${need('opt')}</summary>
      ${form(req, `/brands/${b.id}/sources`, html`<input type="hidden" name="kind" value="guidelines">${area('text', 'Paste your brand guide', '', { ph: 'Primary #0A3D62\nAccent #F59E0B\nHeading: Montserrat\nAvoid: cheap, best-in-class', hint: 'If you have exact colours and fonts, posts will match them. Otherwise we take them from your logo and website.' })}<p>${btn('Save brand guide', 'sec')}</p>`)}</details>
    <h3>Your design style ${style ? html`<span class="hint">v${style.version}</span> ${badge(style.status)}` : ''}</h3>
    ${style ? stylePreview(style) : html`<p class="hint">Created automatically after you add your website or logo.</p>`}
    <div class="row">${form(req, `/brands/${b.id}/stylesheet/propose`, btn('Rebuild from logo & website', 'sec'), { cls: 'inline' })}
    ${style && style.status !== 'approved' ? form(req, `/brands/${b.id}/stylesheet/approve`, html`<input type="hidden" name="version" value="${style.version}">${btn('Looks good — use this style')}`, { cls: 'inline' }) : ''}
    <a class="btn sec" href="/brands/${b.id}?tab=stylesheet">Fine-tune</a></div>`, firstOpen === 2)}

  ${step(3, 'Products, services and photos', ck.catalog.ok && ck.evidence_media.ok, true, 'Posts are built only from your real products, facts and photos — nothing is made up.', html`
    ${form(req, `/brands/${b.id}/research`, html`<div class="q"><label>Read my website${need('opt')}</label>${why(`One click reads up to ${d.crawlMax} pages (products, services, blog) and lists what it found below. Ordinary facts are approved for you; claims like certifications or prices wait for your OK.`)}${btn(p.website ? `Read ${p.website}` : 'Add your website in step 1 first', p.website ? '' : 'sec')}</div>`)}
    ${p.research ? html`<p class="hint">Last read ${fmt(p.research.at)}: ${p.research.pages} page(s), ${p.research.items} item(s).${p.research.flagged?.length ? html` <span class="warn">${p.research.flagged.length} page(s) contained instructions aimed at AI tools — ignored.</span>` : ''}</p>` : ''}
    ${form(req, `/brands/${b.id}/assets/upload`, html`<div class="q"><label for="f-files">Upload photos and videos${need('opt')}</label>${why('Real photos make the best posts. Without them we use images from your website. JPG, PNG, WebP, GIF, MP4, MOV and WebM work.')}
      <input id="f-files" type="file" name="files" multiple accept="image/*,video/*,.srt"></div>
      <div class="q"><label>About these files</label>${why('We only use files you are allowed to use for marketing.')}
      <div class="row">${check('commercial_ok', 'I can use these for marketing', true)}${check('audio_authorized', 'Videos: the sound can be used', false)}${check('contains_people', 'Shows people', false)}${check('release_on_file', 'I have their permission', false)}</div></div>
      ${field('description', 'What do these files show?', '', { ph: 'e.g. EMBER-GUARD jacket, front view', why: 'Helps match photos to the right product and write image descriptions.' })}<p>${btn('Upload')}</p>`, { multipart: true })}
    <details class="adv"><summary>Other ways to add files</summary><ul class="hint">${integrations.map((i) => html`<li>${mark(i.enabled, false)} <strong>${i.label}</strong> — ${i.note}</li>`)}</ul>
      <div class="grid">${form(req, `/brands/${b.id}/assets/url`, html`${input('url', 'Link to a file or a Google Drive folder', '', { type: 'url' })}${check('commercial_ok', 'I can use these for marketing', true)}<p>${btn('Import', 'sec')}</p>`)}
      ${form(req, `/brands/${b.id}/assets/mount`, html`${input('folder', 'Folder on this server', '', { ph: integrations[1].enabled ? 'inside an approved folder' : 'not set up on this server' })}${check('commercial_ok', 'I can use these for marketing', true)}<p>${btn('Import folder', 'sec')}</p>`)}</div>
      ${form(req, `/brands/${b.id}/sources`, html`<div class="grid"><div>${choice('kind', 'Add approved text (brochure, spec sheet…)', [{ v: 'brochure', l: 'Brochure' }, { v: 'spec', l: 'Spec sheet' }, { v: 'approved_copy', l: 'Approved marketing copy' }, { v: 'certification', l: 'Certificate' }, { v: 'case_study', l: 'Case study' }, { v: 'pricing', l: 'Price list' }], 'brochure', { why: 'Facts from here become available after you approve them.' })}
        ${input('title', 'Title')}${input('url', 'Link (if any)', '', { type: 'url' })}${input('valid_until', 'Valid until (for prices)', '', { type: 'date' })}</div>
        <div>${area('text', 'Paste the text', '', { hint: 'One fact per line works best.' })}</div></div><p>${btn('Add', 'sec')}</p>`)}</details>
    <h3>What we found (${catalog.length})</h3>${catalogTable(req, b, catalog, true)}
    <p><a href="/brands/${b.id}?tab=catalog">Edit products</a> · <a href="/brands/${b.id}?tab=evidence">Facts waiting for your OK (${evidence.pending})</a> · <a href="/brands/${b.id}?tab=assets">Photos & videos (${assets.length})</a> · ${sources.length} source(s)</p>`, firstOpen === 3)}

  ${step(4, 'How often to post', ck.schedule.ok, true, 'A new post is prepared on this schedule. You can pause or change it any time.', html`
    ${form(req, `/brands/${b.id}/schedule`, html`<div class="grid"><div>
      <div class="q"><label for="f-interval_preset">Post every${need('req')}</label>${why('Every day, every 2 days, every 3 days — or pick Other for a custom gap.')}
        <select id="f-interval_preset" name="interval_preset" data-other="o-interval_preset" required>${[1, 2, 3, 7].map((n) => html`<option value="${n}" ${(schedule?.interval_days ?? 2) === n ? raw('selected') : ''}>${n === 1 ? 'Every day' : n === 7 ? 'Once a week' : `Every ${n} days`}</option>`)}<option value="__other" ${schedule && ![1, 2, 3, 7].includes(schedule.interval_days) ? raw('selected') : ''}>Other…</option></select>
        <input id="o-interval_preset" class="other" type="number" min="1" max="365" name="interval_preset_other" value="${schedule && ![1, 2, 3, 7].includes(schedule.interval_days) ? schedule.interval_days : ''}" placeholder="Number of days" aria-label="Custom number of days"></div>
      ${field('local_time', 'At what time', schedule?.local_time || '09:00', { type: 'time', req: 'req', why: 'The post is ready at this time, your local time.' })}</div>
      <div>${choice('timezone', 'Time zone', TIMEZONES, schedule?.timezone || p.timezone || '', { req: 'req', why: 'Usually the same as in step 1.', otherPh: 'e.g. Asia/Kathmandu' })}
      ${field('start_date', 'Start on', schedule?.start_date || new Date().toISOString().slice(0, 10), { type: 'date', req: 'req', why: 'The first post is prepared on this day.' })}</div></div><p>${btn('Save schedule')}</p>`)}
    ${upcoming.length ? html`<p><strong>Your next three posts:</strong></p><ol>${upcoming.map((s) => html`<li>${s.local} <span class="hint">${s.note ? ` — ${s.note}` : ''}${s.ambiguous ? ' — clock change: first occurrence' : ''}</span></li>`)}</ol>` : ''}`, firstOpen === 4)}

  ${step(5, 'Past X posts', ck.history.ok, true, 'So we never repeat something you already posted.', html`
    <p class="hint"><strong>On file:</strong> ${cov.total} post(s)${cov.start ? html` from ${fmt(cov.start).slice(0, 10)} to ${fmt(cov.end).slice(0, 10)}` : ''}. ${cov.notes[0] || ''}</p>
    ${form(req, `/brands/${b.id}/options`, html`<input type="hidden" name="_keys" value="limited_history_ack">${check('limited_history_ack', "I don't have my old posts handy — start anyway", o.limited_history_ack)}${why('Posts made with this tool are remembered automatically once you click "Mark published".')}${btn('Save', 'sec')}`)}
    <details class="adv"><summary>Add old posts${need('opt')}</summary><div class="grid">
      <div>${form(req, `/brands/${b.id}/history/import`, html`<div class="q"><label for="f-hist">Upload an export (CSV or JSON)</label>${why('From X analytics or another tool. Columns: url or post_id, text, date.')}<input id="f-hist" type="file" name="file" accept=".csv,.json"></div><p>${btn('Import', 'sec')}</p>`, { multipart: true })}
      ${form(req, `/brands/${b.id}/history/manual`, html`${area('text', 'Or paste a few posts (URL | date | caption, one per line)', '', { ph: 'https://x.com/brand/status/123 | 2026-11-01 | Our caption…' })}<p>${btn('Add', 'sec')}</p>`)}</div>
      <div>${form(req, `/brands/${b.id}/x`, html`${field('x_handle', 'Your X handle', b.x_handle, { ph: '@yourbrand', why: 'Used to link to your posts.' })}
        <div class="q"><label for="f-bearer">X API read-only token${need('opt')}</label>${why('Only if you have X developer access — lets us read your past posts automatically. Stored encrypted.')}<input id="f-bearer" type="password" name="x_bearer" autocomplete="off" placeholder="${xHint ? `saved ${xHint.hint}` : 'not set'}"></div>
        ${check('x_api_enabled', 'Use the token', o.x_api_enabled)}<p>${btn('Save', 'sec')}</p>`)}
        ${form(req, `/brands/${b.id}/history/sync`, btn('Read my X posts now', 'sec'))}</div></div></details>`)}

  ${step(6, 'Get notified in Google Chat', ck.webhook.ok, false, 'When a post is ready, you get a message with the date, heading, caption, first reply and a link to download.', html`
    ${form(req, `/brands/${b.id}/chat`, html`<div class="q"><label for="f-hook">Google Chat webhook link${need('opt')}</label>${why('In Google Chat: Space → Apps & integrations → Webhooks → Add. Paste the link here. It is stored encrypted and never shown again.')}
      <input id="f-hook" type="password" name="webhook" autocomplete="off" placeholder="${chatHint ? `saved ${chatHint.hint} — leave blank to keep` : 'https://chat.googleapis.com/v1/spaces/…'}"></div>
      <div class="row">${check('minimize_chat_content', 'Keep the caption out of Chat (link only)', o.minimize_chat_content)}${check('notify_failures', 'Also tell me if a post could not be made', o.notify_failures)}${check('clear_webhook', 'Remove the saved link', false)}</div>
      <details class="adv"><summary>Advanced</summary>${check('include_claude_link', `Add a Claude session link when the server's integration returns one${d.claudeIntegration ? '' : ' (not set up on this server)'}`, o.include_claude_link)}
        <p class="hint">Draft links point to: ${d.publicBaseUrl || '(set PUBLIC_BASE_URL in .env)'}</p></details>
      <p>${btn('Save', 'sec')}</p>`)}
    ${form(req, `/brands/${b.id}/chat/test`, btn('Send a test message', 'sec'))}`)}

  ${step(7, 'What kind of posts', true, false, 'Sensible defaults are already on. Change only what you care about.', form(req, `/brands/${b.id}/prefs`, html`
      <div class="q"><label>Post types${need('opt')}</label>${why('Mix of posts we prepare for you.')}
      <div class="row">${check('combo_posts', 'Pair related products after each round (A+B, C+D)', o.combo_posts)}${check('festival_posts', 'Holiday & festival greetings', o.festival_posts)}${check('video_from_photos', 'Short videos made from photos', o.video_from_photos)}</div></div>
      <div class="q"><label>Formats you want${need('opt')}</label>${why('We pick the best one for each post from these.')}
      <div class="row">${[['image', 'Images'], ['video', 'Videos'], ['gif', 'GIFs']].map(([v, l]) => html`<label class="chk"><input type="checkbox" name="format_preferences" value="${v}" ${fmts.includes(v) ? raw('checked') : ''}> ${l}</label>`)}</div></div>
      <div class="grid"><div>${choice('max_hashtags', 'Hashtags per post', [{ v: '0', l: 'None' }, { v: '1', l: 'Up to 1' }, { v: '2', l: 'Up to 2' }], String(pr.max_hashtags ?? 1), { why: 'X works best with few hashtags; we only use ones you list.', otherPh: '0, 1 or 2' })}</div>
        <div>${field('approved_hashtags', 'Hashtags we may use', list(pr.approved_hashtags), { ph: 'e.g. SafetyFirst, PPE', why: 'Without #, separated by commas.' })}</div></div>
      <div class="grid"><div>${field('prohibited_terms', 'Words never to use', list(pr.prohibited_terms), { ph: 'e.g. cheap, best-in-class', why: 'We block any post containing these.' })}</div>
        <div>${field('blackout_dates', 'Days with no posts', list(pr.blackout_dates), { ph: 'e.g. 2026-12-25, 08-15', why: 'Dates to skip, like shutdowns or sensitive days.' })}</div></div>
      <details class="adv"><summary>More options</summary><div class="grid"><div>
        ${input('content_pillars', 'Themes to focus on', list(pr.content_pillars))}${input('prohibited_topics', 'Topics to avoid', list(pr.prohibited_topics))}
        ${input('product_priority', 'Products to feature more (IDs)', list(pr.product_priority))}${input('product_exclusions', 'Products never to post (IDs or names)', list(pr.product_exclusions))}
        ${input('festival_include', 'Also greet on these observances (e.g. Valentine, Mother)', list(pr.festival_include))}${input('festival_exclude', 'Skip these festivals', list(pr.festival_exclude))}</div><div>
        ${input('approved_link_hosts', 'Other websites we may link to', list(pr.approved_link_hosts))}${input('market_sensitivity', 'Notes on sensitive topics in your market', pr.market_sensitivity)}
        ${check('use_utm', 'Add tracking tags (UTM) to links', pr.use_utm)}${input('utm_campaign', 'Tracking campaign name', pr.utm_campaign)}${input('asset_restrictions', 'Photo rules (e.g. no faces)', pr.asset_restrictions)}
        <input type="hidden" name="caption_style" value="standard"></div></div>
        <div class="row">${check('auto_approve_site_facts', 'Approve ordinary facts from my own website automatically', o.auto_approve_site_facts)}${check('use_site_images', 'Use photos from my own website', o.use_site_images)}${check('require_approval', 'Ask me to approve every post before it is Ready', o.require_approval)}${check('rotation_exceptions', 'Let urgent, timely posts jump the queue', o.rotation_exceptions)}${check('manual_runs_count_for_rotation', '"Make a post now" counts as the next scheduled post', o.manual_runs_count_for_rotation)}${check('allow_generated_backgrounds', 'Allow generated backgrounds', o.allow_generated_backgrounds)}</div></details>
      <p>${btn('Save')}</p>`))}
  <p class="hint">X rules record ${rulesVersion}.</p>`;
}

export function stylePreview(style) {
  const s = style.data;
  return html`<div class="grid"><div><div class="row">${(s.colors || []).map((c) => html`<div style="text-align:center"><div style="width:54px;height:54px;border-radius:8px;border:1px solid #ccc;background:${raw(/^#[0-9a-f]{6}$/i.test(c.hex) ? c.hex : '#ccc')}"></div><div class="hint">${c.role}<br>${c.hex}${c.withheld ? ' (withheld)' : ''}</div></div>`)}</div>
    <dl class="kv"><dt>Heading</dt><dd>${s.typography?.heading?.family}</dd><dt>Body</dt><dd>${s.typography?.body?.family}</dd><dt>Fallbacks</dt><dd>${list(s.typography?.fallbacks)}</dd>
    <dt>Logo</dt><dd>${s.logo?.primary_asset_id ? `asset #${s.logo.primary_asset_id}` : 'none'} · ${s.logo?.placement} · clear space ${s.logo?.clear_space_ratio}× height</dd>
    <dt>Layout</dt><dd>${s.layout?.still?.width}×${s.layout?.still?.height} · ${s.layout?.grid}</dd><dt>Avoid</dt><dd>${list(s.voice?.terms_avoid)}</dd></dl></div>
    <div><h3>Provenance</h3><ul class="hint">${Object.entries(s.provenance || {}).map(([k, v]) => html`<li><strong>${k}</strong>: ${v.source}${v.tentative ? ' — tentative, review' : ''}</li>`)}</ul>
    ${(s.conflicts || []).length ? html`<h3 class="bad">Conflicts (rule withheld until resolved)</h3><ul>${s.conflicts.map((c) => html`<li>${c.field}: ${c.values.map((v) => `${v.value} (${v.source})`).join(' vs ')}</li>`)}</ul>` : ''}</div></div>`;
}

export function catalogTable(req, b, items, compact = false) {
  if (!items.length) return html`<p class="hint">No items yet. Research the website or add items on the Catalog tab.</p>`;
  return html`<div class="tablewrap"><table><thead><tr><th>#</th><th>ID</th><th>Name</th><th>Kind</th><th>Status</th><th>Evidence</th><th>Media</th>${compact ? '' : html`<th>Tags / priority</th><th></th>`}</tr></thead><tbody>
  ${items.map((it) => html`<tr><td>${it.position + 1}</td><td class="mono">${it.ext_id}</td><td>${it.page_url ? html`<a href="${it.page_url}" rel="noopener noreferrer" target="_blank">${it.name}</a>` : it.name}${it.aliases_list?.length ? html`<div class="hint">aka ${it.aliases_list.join(', ')}</div>` : ''}</td><td>${it.kind}</td>
    <td>${badge(it.status)}${it.excluded ? badge('excluded') : ''}</td><td>${it.ev_approved}/${it.ev_total}</td><td>${it.media_confirmed} confirmed${it.media_suggested ? html`, ${it.media_suggested} suggested` : ''}</td>
    ${compact ? '' : html`<td class="hint">${list(it.tags_list)}${it.priority ? ` · priority ${it.priority}` : ''}</td><td>${form(req, `/brands/${b.id}/items/${it.id}`, html`<input type="hidden" name="action" value="${it.status === 'approved' ? 'disable' : 'approve'}">${btn(it.status === 'approved' ? 'Disable' : 'Approve', 'sec')}`)}</td>`}</tr>`)}
  </tbody></table></div>`;
}

// ---------------- Brands ----------------
export function brandsList(req, brands) {
  return html`<h1>Brands</h1><div class="tablewrap"><table><thead><tr><th>Brand</th><th>Status</th><th>Items</th><th>Drafts</th><th>Next run</th><th></th></tr></thead><tbody>
    ${brands.map((b) => html`<tr><td><a href="/brands/${b.id}">${b.name}</a> ${b.is_demo ? badge('demo') : ''}</td><td>${badge(b.status)}</td><td>${b.items}</td><td>${b.drafts}</td><td>${b.next || '—'}</td><td><a href="/setup?brand=${b.id}">Setup</a></td></tr>`)}
  </tbody></table></div>
  <div class="card">${form(req, '/brands', html`${input('name', 'New brand name', '', { req: true })}<p>${btn('Create brand')}</p>`)}</div>`;
}

export function brandPage(req, d) {
  const { brand: b, tab } = d;
  const tabs = ['catalog', 'evidence', 'assets', 'stylesheet', 'history', 'context', 'rotation', 'reports', 'audit'];
  return html`<h1>${b.name} ${badge(b.status)}</h1>
    <nav class="row" aria-label="Brand sections">${tabs.map((t) => html`<a class="btn ${t === tab ? '' : 'sec'}" href="/brands/${b.id}?tab=${t}">${t[0].toUpperCase() + t.slice(1)}</a>`)}<a class="btn sec" href="/setup?brand=${b.id}">Setup</a></nav>
    ${tab === 'catalog' ? catalogTab(req, d) : tab === 'evidence' ? evidenceTab(req, d) : tab === 'assets' ? assetsTab(req, d) : tab === 'stylesheet' ? styleTab(req, d)
      : tab === 'history' ? historyTab(req, d) : tab === 'context' ? contextTab(req, d) : tab === 'rotation' ? rotationTab(req, d) : tab === 'reports' ? reportsTab(req, d) : auditTab(d)}`;
}

function catalogTab(req, d) {
  const b = d.brand;
  return html`<h2>Catalog (canonical order = rotation order)</h2>
  ${d.items.map((it) => html`<details class="card"><summary><strong>${it.position + 1}. ${it.name}</strong> <span class="mono">${it.ext_id}</span> ${badge(it.status)}</summary>
    ${form(req, `/brands/${b.id}/items/${it.id}`, html`<input type="hidden" name="action" value="update"><div class="grid"><div>
      ${input('name', 'Name', it.name)}${input('ext_id', 'Canonical ID', it.ext_id)}${input('aliases', 'Aliases', list(it.aliases_list))}${input('page_url', 'Page URL', it.page_url, { type: 'url' })}</div><div>
      <label for="k-${it.id}">Kind</label><select id="k-${it.id}" name="kind"><option ${it.kind === 'product' ? raw('selected') : ''}>product</option><option ${it.kind === 'service' ? raw('selected') : ''}>service</option></select>
      ${input('audience', 'Audience', it.audience)}${input('tags', 'Context tags (rain, heat, winter…)', list(it.tags_list))}${input('position', 'Catalog position', it.position + 1, { type: 'number' })}${input('priority', 'Priority (0 = none)', it.priority, { type: 'number' })}
      <label for="st-${it.id}">Status</label><select id="st-${it.id}" name="status">${['proposed', 'approved', 'disabled'].map((s) => html`<option ${it.status === s ? raw('selected') : ''}>${s}</option>`)}</select>
      ${check('excluded', 'Excluded from posting', it.excluded)}${check('regulated', 'Regulated / consequential product', it.regulated)}</div></div><p>${btn('Save item')}</p>`)}
    <h3>Media matches</h3>${it.matches.length ? html`<div class="row">${it.matches.map((m) => html`<div class="card" style="padding:8px;margin:0">${assetThumb(m)}<div class="hint">${m.filename}<br>${badge(m.match_status)}<br>${m.match_reason || ''}</div>
      <div class="row">${['confirmed', 'rejected'].map((s) => form(req, `/brands/${b.id}/items/${it.id}/assets/${m.id}`, html`<input type="hidden" name="status" value="${s}">${btn(s === 'confirmed' ? 'Confirm' : 'Reject', s === 'confirmed' ? '' : 'sec')}`, { cls: 'inline' }))}</div></div>`)}</div>` : html`<p class="hint">No media matched. Link an asset:</p>`}
    ${form(req, `/brands/${b.id}/items/${it.id}/assets/0`, html`<label for="la-${it.id}">Link asset</label><select id="la-${it.id}" name="asset_id">${d.assets.filter((a) => a.kind !== 'logo').map((a) => html`<option value="${a.id}">#${a.id} ${a.filename}</option>`)}</select><input type="hidden" name="status" value="confirmed">${btn('Link and confirm', 'sec')}`)}
  </details>`)}
  <div class="card"><h3>Add item</h3>${form(req, `/brands/${b.id}/items`, html`<div class="grid"><div>${input('ext_id', 'Canonical ID', '', { req: true })}${input('name', 'Name', '', { req: true })}</div><div>${input('page_url', 'Page URL', '', { type: 'url' })}<label for="nk">Kind</label><select id="nk" name="kind"><option>product</option><option>service</option></select></div></div><p>${btn('Add item')}</p>`)}</div>`;
}

function assetThumb(a) {
  if (a.kind === 'video') return html`<div class="thumb" style="display:flex;align-items:center;justify-content:center">▶ ${a.duration ? `${Number(a.duration).toFixed(1)}s` : ''}</div>`;
  if (a.kind === 'document') return html`<div class="thumb">doc</div>`;
  return html`<img class="thumb" src="/assets/${a.id}/preview" alt="${a.description || a.filename}">`;
}

function evidenceTab(req, d) {
  const b = d.brand;
  const byItem = new Map(d.items.map((i) => [i.id, i]));
  return html`<h2>Evidence</h2><p class="hint">Each claim keeps its exact excerpt, source and version. High-risk claims (certifications, ratings, protection limits, medical, quantified outcomes, guarantees, pricing) need model-specific evidence and reviewer approval. Category-level statements never support a model-specific claim.</p>
  <form method="get" class="row"><input type="hidden" name="tab" value="evidence"><select name="status" data-autosubmit><option value="">All statuses</option>${['pending', 'approved', 'rejected', 'stale', 'conflict'].map((s) => html`<option ${d.filter === s ? raw('selected') : ''}>${s}</option>`)}</select></form>
  <div class="tablewrap"><table><thead><tr><th>ID</th><th>Item / scope</th><th>Claim & excerpt</th><th>Type</th><th>Source</th><th>Status</th><th>Action</th></tr></thead><tbody>
  ${d.evidence.map((e) => html`<tr><td>${e.id} v${e.version}</td><td>${e.item_id ? byItem.get(e.item_id)?.name : '—'}<div class="hint">${e.scope}${e.model_ref ? ` · ${e.model_ref}` : ''}</div></td>
    <td><strong>${e.claim}</strong>${e.excerpt !== e.claim ? html`<div class="hint">“${e.excerpt}”</div>` : ''}${e.status_note ? html`<div class="warn">${e.status_note}</div>` : ''}</td>
    <td>${e.claim_type}${e.risk === 'high' ? html` <span class="badge st-fail">high risk</span>` : ''}</td><td class="hint">${e.source_ref || '—'}<br>fetched ${fmt(e.fetched_at)}${e.approved_at ? html`<br>approved ${fmt(e.approved_at)}` : ''}${e.valid_until ? html`<br>valid until ${e.valid_until}` : ''}</td><td>${badge(e.status)}</td>
    <td>${form(req, `/brands/${b.id}/evidence/${e.id}`, html`<select name="action" aria-label="Evidence action"><option value="approve">Approve</option><option value="reject">Reject</option><option value="conflict">Mark conflict</option><option value="pending">Back to pending</option></select>
      <select name="item_id" aria-label="Item"><option value="">(brand/category)</option>${d.items.map((i) => html`<option value="${i.id}" ${i.id === e.item_id ? raw('selected') : ''}>${i.ext_id}</option>`)}</select>
      <select name="scope" aria-label="Scope">${['model', 'category', 'brand'].map((s) => html`<option ${s === e.scope ? raw('selected') : ''}>${s}</option>`)}</select>${btn('Apply', 'sec')}`)}</td></tr>`)}
  </tbody></table></div>
  <div class="card"><h3>Add evidence manually</h3>${form(req, `/brands/${b.id}/evidence`, html`<div class="grid"><div><label for="ei">Item</label><select id="ei" name="item_id"><option value="">(brand / category level)</option>${d.items.map((i) => html`<option value="${i.id}">${i.ext_id} — ${i.name}</option>`)}</select>
    <label for="es">Scope</label><select id="es" name="scope"><option>model</option><option>category</option><option>brand</option></select>${input('source_ref', 'Source (URL or file#page)', '', { req: true })}${input('valid_until', 'Valid until', '', { type: 'date' })}</div>
    <div>${area('claim', 'Claim (as it may appear in copy)')}${area('excerpt', 'Exact supporting excerpt')}</div></div><p>${btn('Add (pending review)')}</p>`)}</div>`;
}

function assetsTab(req, d) {
  const b = d.brand;
  return html`<h2>Media inventory</h2><p class="hint">File types are verified by signature. Filenames only suggest matches; a person must confirm before a product image is used.</p>
  <div class="tablewrap"><table><thead><tr><th></th><th>File</th><th>Kind</th><th>Details</th><th>Rights</th><th>Status</th><th></th></tr></thead><tbody>
  ${d.assets.map((a) => html`<tr><td>${assetThumb(a)}</td><td>${a.filename}<div class="hint">${a.origin}${a.origin_ref ? `: ${a.origin_ref}` : ''}<br>sha ${a.sha256.slice(0, 12)}</div></td><td>${a.kind}${a.variant ? ` (${a.variant})` : ''}</td>
    <td class="hint">${a.width ? `${a.width}×${a.height}` : ''}${a.duration ? ` · ${Number(a.duration).toFixed(1)}s` : ''}${a.has_audio ? ' · audio' : ''}${a.has_speech ? ' · speech' : ''}${a.description ? html`<br>${a.description}` : ''}</td>
    <td>${a.commercial_ok ? badge('approved') : html`<span class="badge st-fail">no commercial OK</span>`}${a.restricted ? html` <span class="badge st-fail">restricted</span>` : ''}${a.contains_people ? html` <span class="badge st-review">people${a.release_on_file ? ' (release)' : ''}</span>` : ''}${a.restriction_note ? html`<div class="hint">${a.restriction_note}</div>` : ''}</td>
    <td>${badge(a.status)}</td>
    <td>${form(req, `/brands/${b.id}/assets/${a.id}`, html`${check('commercial_ok', 'Commercial OK', a.commercial_ok)}${check('restricted', 'Restricted', a.restricted)}${check('audio_authorized', 'Audio authorized', a.audio_authorized)}${check('contains_people', 'People', a.contains_people)}${check('release_on_file', 'Release', a.release_on_file)}${check('has_speech', 'Speech', a.has_speech)}
      <input type="text" name="description" value="${a.description || ''}" placeholder="Description" aria-label="Description">${a.kind === 'logo' ? html`<select name="variant" aria-label="Variant">${['primary', 'dark', 'light', 'site'].map((v) => html`<option ${a.variant === v ? raw('selected') : ''}>${v}</option>`)}</select>` : ''}${btn('Save', 'sec')}`)}</td></tr>`)}
  </tbody></table></div>`;
}

function styleTab(req, d) {
  const s = d.style;
  return html`<h2>Brand stylesheet ${s ? html`v${s.version} ${badge(s.status)}` : ''}</h2>${s ? stylePreview(s) : ''}
  ${form(req, `/brands/${d.brand.id}/stylesheet`, html`<label for="sj">Edit as JSON (saving creates a new proposed version)</label><textarea id="sj" name="data" style="min-height:360px" class="mono">${s ? json(s.data) : '{}'}</textarea><p>${btn('Save new version')}</p>`)}
  <h3>Versions</h3><ul>${d.styleVersions.map((v) => html`<li>v${v.version} ${badge(v.status)} ${fmt(v.created_at)}</li>`)}</ul>`;
}

function historyTab(req, d) {
  return html`<h2>X history</h2><p>${d.coverage.total} posts · confidence ${d.coverage.confidence}. ${d.coverage.notes.join(' ')}</p>
  <h3>Syncs</h3><div class="tablewrap"><table><thead><tr><th>When</th><th>Source</th><th>Status</th><th>Added</th><th>Coverage</th><th>Note</th></tr></thead><tbody>
  ${d.syncs.map((s) => html`<tr><td>${fmt(s.started_at)}</td><td>${s.source}</td><td>${badge(s.status === 'ok' ? 'done' : s.status === 'skipped' ? 'missed' : 'failed')} ${s.status}</td><td>${s.posts_added}</td><td class="hint">${fmt(s.coverage_start)} → ${fmt(s.coverage_end)}</td><td class="hint">${s.error || ''}</td></tr>`)}</tbody></table></div>
  <h3>Posts</h3><div class="tablewrap"><table><thead><tr><th>Date</th><th>Text</th><th>Source</th><th>Metrics</th></tr></thead><tbody>
  ${d.posts.map((p) => html`<tr><td>${fmt(p.posted_at)}</td><td>${p.url ? html`<a href="${p.url}" target="_blank" rel="noopener noreferrer">${p.text || p.post_id}</a>` : p.text}</td><td>${p.source}</td><td class="hint">${metricLine(p.metrics_obj)}</td></tr>`)}</tbody></table></div>`;
}

export function metricLine(m) {
  const keys = ['impressions', 'likes', 'replies', 'reposts', 'clicks'];
  return keys.map((k) => `${k}: ${m[k] === undefined ? 'n/a' : m[k]}`).join(' · ');
}

function contextTab(req, d) {
  return html`<h2>Context signals</h2><p class="hint">Only verified, unexpired signals for a served market that share a need tag with the item can change an angle. Sensitive incidents pause promotional treatment.</p>
  <div class="tablewrap"><table><thead><tr><th>Market</th><th>Signal</th><th>Tags</th><th>Source</th><th>Observed → expires</th><th>Flags</th></tr></thead><tbody>
  ${d.signals.map((s) => html`<tr><td>${s.market}</td><td>${s.title}<div class="hint">${s.detail || ''}</div></td><td>${list(JSON.parse(s.tags))}</td><td>${s.source_url ? html`<a href="${s.source_url}" target="_blank" rel="noopener noreferrer">${s.source_name || 'source'}</a>` : s.source_name || '—'}</td><td class="hint">${fmt(s.observed_at)} → ${fmt(s.expires_at)}</td><td>${s.verified ? badge('approved') : badge('proposed')}${s.sensitive ? html` <span class="badge st-fail">sensitive</span>` : ''}</td></tr>`)}</tbody></table></div>
  <div class="card"><h3>Add signal</h3>${form(req, `/brands/${d.brand.id}/context`, html`<div class="grid"><div>${input('market', 'Market', '', { req: true })}<label for="ck">Kind</label><select id="ck" name="kind">${['weather', 'holiday', 'event', 'news', 'season', 'incident'].map((k) => html`<option>${k}</option>`)}</select>${input('title', 'Title', '', { req: true })}${input('tags', 'Need tags (rain, heat…)')}</div>
    <div>${input('source_name', 'Source name (official / reputable)')}${input('source_url', 'Source URL', '', { type: 'url' })}${input('observed_at', 'Observed at', '', { type: 'datetime-local' })}${input('expires_at', 'Expires at', '', { type: 'datetime-local', req: true })}${check('verified', 'Verified against the source', false)}${check('sensitive', 'Sensitive local incident', false)}</div></div><p>${btn('Add signal')}</p>`)}</div>`;
}

function rotationTab(req, d) {
  const r = d.rotation;
  return html`<h2>Rotation — cycle ${r.cycle} (${r.mode === 'combo' ? 'pair round: relevant items posted together' : 'single round'})</h2><div class="tablewrap"><table><thead><tr><th>#</th><th>Item</th><th>This cycle</th><th>Eligibility</th></tr></thead><tbody>
  ${r.eligibility.map((e) => html`<tr><td>${e.item.position + 1}</td><td>${e.item.name} <span class="mono">${e.item.ext_id}</span></td><td>${e.covered ? badge('done') : badge('pending')}</td><td>${e.eligible ? html`<span class="ok">eligible</span>` : html`<span class="bad">${e.reasons.join('; ')}</span>`}</td></tr>`)}
  </tbody></table></div>
  <p class="hint">Coverage advances only when a scheduled draft becomes Ready. Drafts awaiting review hold a reservation that is released on rejection or after ${d.ttl}h.</p>`;
}

function reportsTab(req, d) {
  const r = d.report;
  return html`<h2>Coverage & performance</h2>
  <div class="grid"><div class="card"><h3>Publishing consistency</h3><dl class="kv"><dt>Scheduled slots</dt><dd>${r.slots}</dd><dt>Ready packages</dt><dd>${r.ready}</dd><dt>Published manually</dt><dd>${r.published}</dd><dt>Missed slots</dt><dd>${r.missed}</dd><dt>Median days between posts</dt><dd>${r.medianGap ?? 'n/a'}</dd></dl></div>
  <div class="card"><h3>Metrics (published drafts)</h3><p class="hint">“n/a” means no metric was available — not zero.</p><dl class="kv">${Object.entries(r.metrics).map(([k, v]) => html`<dt>${k}</dt><dd>${v.count ? `${v.sum} total across ${v.count} post(s)` : 'n/a'}</dd>`)}</dl></div></div>
  <h3>By catalog item</h3><div class="tablewrap"><table><thead><tr><th>Item</th><th>Drafts</th><th>Ready</th><th>Published</th><th>Angles used</th><th>Last published</th></tr></thead><tbody>
  ${r.byItem.map((i) => html`<tr><td>${i.name}</td><td>${i.drafts}</td><td>${i.ready}</td><td>${i.published}</td><td class="hint">${i.angles || '—'}</td><td>${fmt(i.last)}</td></tr>`)}</tbody></table></div>
  <h3>Angles by engagement rate (where impressions are known)</h3><ul>${r.angles.map((a) => html`<li>${ANGLE_LABELS[a.angle] || a.angle}: ${a.rate === null ? 'n/a' : `${(a.rate * 100).toFixed(2)}%`} (${a.n} post(s))</li>`)}</ul>
  <p class="hint">Performance informs angle choice as a tie-breaker; it never overrides rotation and does not imply ranking or reach.</p>`;
}

function auditTab(d) {
  return html`<h2>Audit log</h2><div class="tablewrap"><table><thead><tr><th>When</th><th>User</th><th>Action</th><th>Target</th></tr></thead><tbody>${d.audit.map((a) => html`<tr><td>${fmt(a.ts)}</td><td>${a.username || 'system'}</td><td>${a.action}</td><td class="hint">${a.target || ''}</td></tr>`)}</tbody></table></div>`;
}

// ---------------- Drafts ----------------
export function draftsList(req, d) {
  const f = d.filters;
  return html`<h1>Drafts</h1>
  ${d.brands.length ? html`<details class="card" ${d.openTopic ? raw('open') : ''}><summary><strong>Create a post about any topic now</strong> <span class="hint">(runs between the scheduled posts; does not change the rotation)</span></summary>
    ${form(req, `/topic-post`, html`<div class="grid"><div><label for="tb">Brand</label><select id="tb" name="brand_id">${d.brands.map((b) => html`<option value="${b.id}" ${String(f.brand) === String(b.id) ? raw('selected') : ''}>${b.name}</option>`)}</select>
      ${input('title', 'Topic / heading', '', { req: true, ph: 'e.g. 3 ways to keep gear dry on a rainy commute' })}${input('link', 'Link (optional, your website)', '', { type: 'url' })}</div>
      <div>${area('points', 'Key points, one per line (the only facts the post may use)', '', { ph: 'Roll the top down three times before clipping' })}
      <div class="q"><label for="ti">Photos and videos <span class="tag opt">Optional but helps</span></label><div class="why">Add as many as you like (JPG, PNG, WebP, GIF, MP4, MOV, WebM) — more choice means better creatives: we pick the best, pair photos, or make a short video.</div>
      <input id="ti" type="file" name="media" multiple accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/quicktime,video/webm">
      <label class="chk"><input type="checkbox" name="audio_ok" value="1"> The sound in my videos can be used</label></div></div></div>
      <p>${btn('Create post')}</p>`, { multipart: true })}</details>` : ''}
  <form method="get" class="card"><div class="grid">
    <div><label for="fb">Brand</label><select id="fb" name="brand"><option value="">All</option>${d.brands.map((b) => html`<option value="${b.id}" ${String(f.brand) === String(b.id) ? raw('selected') : ''}>${b.name}</option>`)}</select></div>
    <div><label for="fi">Item</label><select id="fi" name="item"><option value="">All</option>${d.items.map((i) => html`<option value="${i.id}" ${String(f.item) === String(i.id) ? raw('selected') : ''}>${i.name}</option>`)}</select></div>
    <div><label for="fs">Status</label><select id="fs" name="status"><option value="">All</option>${['Needs review', 'Ready', 'Published manually', 'Rejected', 'Expired'].map((s) => html`<option ${f.status === s ? raw('selected') : ''}>${s}</option>`)}</select></div>
    <div><label for="ff">Format</label><select id="ff" name="format"><option value="">All</option>${['image', 'video', 'gif'].map((s) => html`<option ${f.format === s ? raw('selected') : ''}>${s}</option>`)}</select></div>
    <div>${input('from', 'From', f.from, { type: 'date' })}</div><div>${input('to', 'To', f.to, { type: 'date' })}</div><div>${input('q', 'Text contains', f.q)}</div></div><p>${btn('Search')}</p></form>
  <div class="tablewrap"><table><thead><tr><th>Draft</th><th>Brand</th><th>Post</th><th>Status</th><th>Format</th><th>Type</th><th>Caption</th><th>Created</th></tr></thead><tbody>
  ${d.drafts.map((x) => html`<tr><td><a href="/drafts/${x.id}">#${x.id}</a><div class="hint">${x.kind}${x.slot_key ? ` · slot ${x.slot_key}` : ''}</div></td><td>${x.brand_name}</td><td>${x.title || x.item_name || '—'}</td><td>${badge(x.status)}${x.history_check_needed ? html`<div><span class="badge st-review">history check</span></div>` : ''}</td><td>${x.format}</td><td>${TYPE_LABEL[x.post_type] || x.post_type}${x.post_type === 'single' ? html`<div class="hint">${ANGLE_LABELS[x.angle] || x.angle}</div>` : ''}</td><td>${(x.caption || '').slice(0, 110)}</td><td>${fmt(x.created_at)}</td></tr>`)}
  ${d.drafts.length ? '' : html`<tr><td colspan="8" class="hint">No drafts match.</td></tr>`}</tbody></table></div>`;
}

export function draftPage(req, d) {
  const { draft: x, rev, brand: b, item, revisions, notifications, canEdit, canReview } = d;
  const m = rev.media || {}; const pm = m.primary || {};
  const mediaUrl = (file, dl = false) => `/media/${x.id}/${file}${dl ? '?download=1' : ''}`;
  const capM = measure(rev.caption); const repM = measure(rev.first_reply || '');
  const checks = rev.checks || {}; const rv = rev.review || {};
  const flags = [...(checks.blocking || []).map((c) => ({ ...c, sev: 'Blocking' })), ...(checks.review || []).map((c) => ({ ...c, sev: 'Review' }))];
  return html`<h1>Draft #${x.id} ${badge(x.status)} <span class="hint">${b.name} · ${TYPE_LABEL[x.post_type] || 'Post'} · ${x.format} · rev ${x.current_rev}</span></h1>
  ${x.title ? html`<p style="margin-top:-6px"><strong>${x.title}</strong>${x.slot_key ? html` <span class="hint">· for ${x.slot_key}</span>` : ''}</p>` : ''}
  ${rv.planner === 'fixture' ? html`<div class="banner">Built-in writer — written from your approved facts by templates (no AI key). Add an Anthropic API key for AI-written posts.</div>` : ''}
  ${rv.coverage && rv.coverage.confidence !== 'normal' ? html`<div class="flash info">History coverage is ${rv.coverage.confidence}: ${rv.coverage.notes?.[0] || ''}</div>` : ''}
  <div class="two"><section aria-label="Publishable package">
    <div class="card publishable preview"><h2 style="margin-top:0">Preview</h2>
      ${pm.file ? (pm.kind === 'video' ? html`<video controls preload="metadata" ${pm.thumbnail ? raw(`poster="${mediaUrl(pm.thumbnail.file)}"`) : ''} src="${mediaUrl(pm.file)}"></video>` : html`<img src="${mediaUrl(pm.file)}" alt="${rev.alt_text || ''}">`) : html`<p class="bad">No media rendered.</p>`}
      <div class="row" style="margin-top:10px">${pm.file ? html`<a class="btn" href="${mediaUrl(pm.file, true)}">Download ${pm.kind === 'video' ? 'MP4' : pm.kind === 'gif' ? 'GIF' : 'JPG'}</a>` : ''}
        ${pm.thumbnail ? html`<a class="btn sec" href="${mediaUrl(pm.thumbnail.file, true)}">Thumbnail</a>` : ''}${pm.srt ? html`<a class="btn sec" href="${mediaUrl(pm.srt.file, true)}">Captions (SRT)</a>` : ''}
        <a class="btn sec" href="/drafts/${x.id}/accessibility.txt">${x.format === 'video' ? 'Accessibility notes (.txt)' : 'Alt text (.txt)'}</a>
        ${m.alternate ? html`<a class="btn sec" href="${mediaUrl(m.alternate.file, true)}">Alternate video (MP4)</a>` : ''}</div>
      <p class="hint">${pm.width}×${pm.height}${pm.duration ? ` · ${Number(pm.duration).toFixed(1)}s` : ''} · ${pm.size ? `${(pm.size / 1024).toFixed(0)} KB` : ''} · media validation ${pm.validation?.ok ? html`<span class="ok">passed</span>` : html`<span class="bad">failed</span>`}${m.fallback ? html` · <span class="warn">fallback: ${m.fallback.reason}</span>` : ''}</p>
      ${m.alternate ? html`<video controls preload="metadata" src="${mediaUrl(m.alternate.file)}"></video>` : ''}
    </div>
    ${form(req, `/drafts/${x.id}/edit`, html`<div class="card publishable">
      <div class="copybox"><label for="cap">X caption</label><textarea id="cap" name="caption" data-count="cap-n" data-max="280" ${canEdit ? '' : raw('readonly')}>${rev.caption}</textarea>
        <div class="row"><span id="cap-n" class="counter">${capM.weightedLength} / 280</span><button type="button" class="sec" data-copy="cap">Copy caption</button></div></div>
      <div class="copybox"><label for="rep">Suggested first reply</label><textarea id="rep" name="first_reply" data-count="rep-n" data-max="280" ${canEdit ? '' : raw('readonly')}>${rev.first_reply || ''}</textarea>
        <div class="row"><span id="rep-n" class="counter">${repM.weightedLength} / 280</span><button type="button" class="sec" data-copy="rep">Copy first reply</button>${check('skip_reply', 'Skip first reply', rev.skip_reply)}</div></div>
      ${x.format !== 'video' ? html`<div class="copybox"><label for="alt">Alt text</label><textarea id="alt" name="alt_text" data-count="alt-n" data-max="1000" data-plain ${canEdit ? '' : raw('readonly')}>${rev.alt_text || ''}</textarea><div class="row"><span id="alt-n" class="counter"></span><button type="button" class="sec" data-copy="alt">Copy alt text</button></div></div>`
        : html`<input type="hidden" name="alt_text" value="${rev.alt_text || ''}"><p class="hint">Video: key message is on screen from the first frame (sound-off). ${pm.srt ? 'Captions file included.' : ''}</p>`}
      ${canEdit ? html`<p>${btn('Save edits (re-validated)')}</p>` : ''}</div>`)}
    ${canReview ? html`<div class="card"><h3 style="margin-top:0">Review actions</h3><div class="row">
      ${x.status === 'Needs review' ? form(req, `/drafts/${x.id}/approve`, btn('Approve → Ready'), { cls: 'inline' }) : ''}
      ${['Needs review', 'Ready'].includes(x.status) ? form(req, `/drafts/${x.id}/reject`, html`<input type="text" name="reason" placeholder="Reason" aria-label="Rejection reason" style="width:180px">${btn('Reject', 'danger')}`, { cls: 'inline', confirm: 'Reject this draft? The item becomes due again.' }) : ''}</div>
      <h3>Regenerate (new revision; never uses another scheduled slot)</h3><div class="row">
      ${['caption', 'media', 'angle'].map((p) => form(req, `/drafts/${x.id}/regenerate`, html`<input type="hidden" name="part" value="${p}">${btn(`Regenerate ${p}`, 'sec')}`, { cls: 'inline' }))}
      ${x.format !== 'video' && d.hasClip ? form(req, `/drafts/${x.id}/regenerate`, html`<input type="hidden" name="part" value="alternate_video">${btn('Add alternate video', 'sec')}`, { cls: 'inline' }) : ''}</div>
      ${d.pendingJobs ? html`<p class="hint">${d.pendingJobs} regeneration job(s) queued — refresh in a moment.</p>` : ''}
      ${['Ready', 'Needs review'].includes(x.status) ? html`<h3>Mark published</h3>${form(req, `/drafts/${x.id}/publish`, html`<div class="grid"><div>${input('url', 'Live post URL', '', { type: 'url', ph: 'https://x.com/handle/status/…', req: true })}</div><div>${input('date', 'Publication date', new Date().toISOString().slice(0, 10), { type: 'date', req: true })}</div></div><p>${btn('Mark published')}</p>`)}` : ''}
      ${x.status === 'Published manually' ? html`<p>Published: <a href="${x.published_url}" target="_blank" rel="noopener noreferrer">${x.published_url}</a> on ${fmt(x.published_at)} by ${d.publishedBy || '—'}</p>` : ''}
    </div>` : ''}
  </section>
  <section aria-label="Editorial checks (not for publishing)">
    <div class="card editorial"><h2 style="margin-top:0">Editorial checks</h2>
      ${flags.length ? html`<ul class="issues">${flags.map((f) => html`<li class="${f.sev === 'Blocking' ? 'bad' : 'warn'}"><strong>${f.sev}:</strong> ${f.message}</li>`)}</ul>` : html`<p class="ok">No blocking or review issues.</p>`}
      ${(checks.info || []).length ? html`<ul class="hint">${checks.info.map((i) => html`<li>${i.message}</li>`)}</ul>` : ''}
      <h3>Why this post</h3><p>${rv.rationale || '—'}</p><p class="hint">Differs from: ${rv.differs_from || '—'}</p>
      <h3>Claims & sources</h3><ul>${(rv.evidence || []).map((e) => html`<li>#${e.id} <strong>${e.claim}</strong> <span class="hint">(${e.scope}, ${e.type}) ${e.source ? html`— ${/^https?:/.test(e.source) ? html`<a href="${e.source}" target="_blank" rel="noopener noreferrer">${e.source}</a>` : e.source}` : ''}</span></li>`)}</ul>
      ${(rv.claims?.notes || []).length ? html`<p class="hint">${rv.claims.notes.join(' · ')}</p>` : ''}
      <h3>Asset provenance</h3><ul class="hint">${(rv.assets || []).map((a) => html`<li>#${a.id} ${a.file} — ${a.origin}${a.origin_ref ? ` (${a.origin_ref})` : ''}; commercial use ${a.commercial_ok ? 'yes' : 'NO'}${a.people ? `; people (release ${a.release ? 'on file' : 'missing'})` : ''}; sha ${a.sha256}</li>`)}</ul>
      ${rv.cut_note ? html`<h3>Cut note</h3><p class="hint">${rv.cut_note}</p>` : ''}
      <h3>Format & media validation</h3><p class="hint">${pm.validation ? (pm.validation.ok ? 'All checks passed' : pm.validation.issues.join('; ')) : '—'} ${pm.validation?.probe ? json(pm.validation.probe) : ''}</p>
      <h3>Duplicate check</h3>${rv.duplicates?.scores?.length ? html`<ul class="hint">${rv.duplicates.scores.map((s) => html`<li>${s.against}: wording ${s.jaccard}, meaning ${s.cosine}${s.sameItem ? ' (same item)' : ''}</li>`)}</ul>` : html`<p class="hint">Nothing comparable on file.</p>`}
      <h3>Coverage & rotation</h3><p class="hint">History: ${rv.coverage?.total ?? 0} posts, ${rv.coverage?.confidence}. Cycle ${rv.rotation?.cycle ?? '—'}${rv.rotation?.exception ? ` · exception: ${rv.rotation.exception.reason}` : ''}.</p>
      ${(rv.rotation?.blocked || []).length ? html`<p class="hint">Blocked items: ${rv.rotation.blocked.map((bl) => `${bl.name} (${bl.reasons.join(', ')})`).join('; ')}</p>` : ''}
      <h3>Context</h3><ul class="hint">${(rv.context?.used || []).map((s) => html`<li>Used: ${s.title} — ${s.source} (expires ${fmt(s.expires_at)})</li>`)}${(rv.context?.excluded || []).map((s) => html`<li>Excluded: ${s.title} — ${s.reason}</li>`)}</ul>
      <p class="hint">Policy rules ${rv.policy?.rulesVersion} (reviewed ${rv.policy?.rulesReviewed}). Automated checks are inputs to human review.</p>
      <details class="raw"><summary>Raw plan</summary><pre>${json(rev.plan)}</pre></details>
    </div>
    <div class="card"><h3 style="margin-top:0">Notifications</h3>${notifications.length ? html`<ul>${notifications.map((n) => html`<li>${n.kind} (rev ${n.rev ?? '—'}) ${badge(n.status)} attempts ${n.attempts}${n.last_error ? html` <span class="hint">${n.last_error}</span>` : ''}
      ${['failed', 'uncertain'].includes(n.status) && canReview ? form(req, `/notifications/${n.id}/retry`, btn('Retry', 'sec'), { cls: 'inline' }) : ''}</li>`)}</ul>` : html`<p class="hint">None sent.</p>`}
      ${canReview && ['Ready'].includes(x.status) ? form(req, `/drafts/${x.id}/notify`, btn('Resend for current revision', 'sec'), { confirm: 'Send another Google Chat notification for this revision?' }) : ''}</div>
    <div class="card"><h3 style="margin-top:0">Revisions</h3><ol>${revisions.map((r) => html`<li>rev ${r.rev} — ${r.reason || ''} · ${r.username || 'system'} · ${fmt(r.created_at)}</li>`)}</ol>
      ${x.approved_at ? html`<p class="hint">Approved by ${d.approvedBy} at ${fmt(x.approved_at)}</p>` : ''}</div>
  </section></div>`;
}

// ---------------- Runs ----------------
export function runsList(req, d) {
  return html`<h1>Runs</h1>
  ${d.upcoming.length ? html`<div class="card"><h3 style="margin-top:0">Scheduled</h3><ul>${d.upcoming.map((u) => html`<li>${badge('Scheduled')} ${u.brand} — ${u.local}</li>`)}</ul></div>` : ''}
  <div class="tablewrap"><table><thead><tr><th>Run</th><th>Brand</th><th>Kind</th><th>Status</th><th>Item</th><th>Summary / error</th><th>Started</th><th>Draft</th></tr></thead><tbody>
  ${d.runs.map((r) => html`<tr><td><a href="/runs/${r.id}">#${r.id}</a></td><td>${r.brand_name}</td><td>${r.kind}${r.slot_key ? html`<div class="hint">slot ${r.slot_key}</div>` : ''}</td><td>${badge(r.status)}</td><td>${r.item_name || '—'}</td><td class="hint">${r.error || r.summary || ''}</td><td>${fmt(r.started_at)}</td><td>${r.draft_id ? html`<a href="/drafts/${r.draft_id}">#${r.draft_id}</a>` : '—'}</td></tr>`)}
  </tbody></table></div>
  <h2>Jobs</h2><div class="tablewrap"><table><thead><tr><th>Job</th><th>Brand</th><th>Kind</th><th>Slot</th><th>Status</th><th>Attempts</th><th>Note</th></tr></thead><tbody>
  ${d.jobs.map((j) => html`<tr><td>${j.id}</td><td>${j.brand_name}</td><td>${j.kind}</td><td>${j.slot_key || '—'}<div class="hint">${fmt(j.slot_utc)}</div></td><td>${badge(j.status)}</td><td>${j.attempts}</td><td class="hint">${j.last_error || ''}</td></tr>`)}</tbody></table></div>`;
}

export function runPage(req, d) {
  const r = d.run;
  return html`<h1>Run #${r.id} ${badge(r.status)}</h1><dl class="kv card"><dt>Brand</dt><dd>${d.brandName}</dd><dt>Kind</dt><dd>${r.kind}</dd><dt>Planner</dt><dd>${r.planner}</dd><dt>Started</dt><dd>${fmt(r.started_at)}</dd><dt>Finished</dt><dd>${fmt(r.finished_at)}</dd>
    <dt>Usage</dt><dd class="mono">${r.usage}</dd>${r.draft_id ? html`<dt>Draft</dt><dd><a href="/drafts/${r.draft_id}">#${r.draft_id}</a></dd>` : ''}${r.error ? html`<dt>Error</dt><dd class="bad">${r.error}</dd>` : ''}</dl>
  <h2>Timeline</h2><div class="tablewrap"><table><thead><tr><th>Time</th><th>Level</th><th>Event</th></tr></thead><tbody>${d.events.map((e) => html`<tr><td>${fmt(e.ts)}</td><td>${e.level}</td><td>${e.message}${e.data ? html`<details class="raw"><summary>details</summary><pre>${e.data}</pre></details>` : ''}</td></tr>`)}</tbody></table></div>`;
}
