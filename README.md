# X Post Studio

**Fill in your brand once, then get a ready-to-post X (Twitter) package on your schedule.** Each package has a caption, a first reply, and an on-brand image or video. You review it, copy, download and post it yourself. The app never posts to X for you.

It works for products, services and mixed catalogs. It reads your website, builds your brand style from your logo and site, rotates through your catalog, pairs related items, adds festival greetings for your country, and checks every post against your real facts and X's rules.

> **New here? Follow [SETUP.md](SETUP.md).** It's a 10-minute, no-coding guide.

![Sample creatives: product card, combo pair, festival greeting, blog topic card](docs/images/samples.jpg)

## Benefits

- **Set up once, get posts on a schedule.** Brand, website, logo and posting frequency are entered one time; after that a ready-to-post package arrives on every slot.
- **Every claim is backed by your own website.** Certifications, ratings, prices and guarantees must match approved facts from your pages, or the post waits for a person. Nothing is invented.
- **No repeats.** Wording, meaning, angle and images are compared with your past posts, so the feed never looks recycled.
- **On-brand images and short videos without a designer.** Your own product photos are placed on a branded card with your colours and logo, or turned into a short vertical video.
- **Covers the whole catalog fairly.** Every product and service gets its turn in order, then related items are paired, with blog topics and festival greetings mixed in.
- **You stay in control.** The app never posts to X. You get a Google Chat message, review the package, and post it yourself.
- **Works without an AI key.** With an Anthropic API key it writes with Claude; without one, a built-in writer composes posts from approved facts only.

---

## Quick start

Requires Node.js 22.13 or later. FFmpeg comes bundled; nothing else to install.

```powershell
npm install
```
```powershell
npm run setup
```
```powershell
npm run app
```

Then open **http://127.0.0.1:3000** and sign in with the admin login you created.

`npm run setup` creates `.env` with a fresh encryption key, your admin login and the database. Add `-- --demo` to include a sample brand. `npm run app` starts the web app and the background worker together.

| Command | What it does |
| --- | --- |
| `npm run setup` | First-time setup (run again to reset the admin password) |
| `npm run app` | Start web app + worker (keep it running for scheduled posts) |
| `npm start` / `npm run worker` | Start them separately |
| `npm test` | Run the automated tests |
| `node src/cli.js create-user <name> [--admin]` | Add another user |
| `node src/cli.js grant <name> <brandId> editor\|reviewer\|viewer` | Give a user access to a brand |
| `node src/cli.js run-once` | Run the worker once |
| `node src/cli.js purge` | Apply the data retention policy |

## How it posts (fill in once, then it runs)

1. **Setup once:** brand name, website, logo, posting frequency and festival calendar country. Researching the website finds products, services and blog articles, their facts and their own images, and builds the stylesheet from the site and logo.
   - Ordinary facts from the brand's own pages are approved automatically.
   - Certifications, ratings, temperatures, percentages, guarantees and prices always wait for a person.
2. **Rotation:** one post per item in catalog order (A, B, C, D …). Then a **pair round** posts related items together (A+B, C+D …). Pairs are formed only when the items share a need tag or have overlapping features; an item with no relevant partner gets a single post. Then singles again, and so on. Blog topics are interleaved with products.
3. **Festivals:** a public holiday in the chosen calendars gets a greeting post on the day (one per festival). Observances are used only if you opt in, and days of mourning never get a greeting. A festival post replaces that slot; the rotation continues at the next slot. The calendars are Google's public holiday feeds, which need no key.
4. **Manual topic:** "Create a post about any topic now" on the Drafts page takes a heading, key points and an optional image or link, and makes a one-off post between the scheduled ones. Risky claims in the points are flagged instead of published.
5. **Images:** in order of preference: uploaded media, images from the item's own web page, then a generated branded card (pair, festival, or a text card for topics). Products are never drawn or generated. Short vertical videos are built from product photos when there is no clip. Stock and AI image sources are not connected.
6. **Google Chat:** every Ready post sends one message: **📅 date · brand**, then the **post heading**, the post type, the caption, the first reply and the preview link.
7. **You:** open the link, download the image or video, copy the caption and first reply, and post on X. Optionally mark it published so the tool remembers.

## What it does

| Area | Behaviour |
| --- | --- |
| UI | Authenticated server-rendered pages: **Setup** (guided checklist, partial saves), **Brands** (catalog, evidence, assets, stylesheet, history, context, rotation, reports, audit), **Drafts** (search by brand / item / date / status / format, preview, copy, download, edit, regenerate, approve, reject, mark published) and **Runs** (status labels, timeline, jobs, missed slots). Every page ends with **Built by Akshay Bhimani - Senior SEO Strategist.** |
| Onboarding | Brand and campaign; creative sources with commercial-use and restriction flags; logo variants and guidelines; X handle, read-only token and history import; website research; schedule (with the next three runs shown); Google Chat webhook (masked) with a **Send test** button; editorial preferences. Activation is gated on identity, an approved catalog item that has evidence and media, a history source (or an explicit limited-history acknowledgment), and a valid schedule. **Draft-only test run** works before activation. |
| Research | A bounded crawl of the homepage, navigation and sitemap that respects robots.txt, with page and request caps. It proposes items (JSON-LD Product/Service or product/service URL patterns), evidence candidates, logo candidates (stored **restricted** until confirmed), colors and fonts. Every fetch becomes an immutable source version. Instruction-like text is flagged and never becomes evidence. Before planning, the exact item page is re-read; evidence whose excerpt disappeared is marked *stale*. |
| Stylesheet | Versioned, with per-field provenance. Order of trust: guidelines > user > official logo > site CSS > defaults. Site-derived values are marked *tentative*; conflicts are flagged and the conflicting rule is withheld. |
| Evidence | Each claim is versioned and records the item, scope (model / category / brand), excerpt, source and dates. **High-risk claims** (certifications, standards, ratings, protection limits, medical, quantified outcomes, guarantees, pricing, superlatives) in the caption, reply or alt text must literally match **approved, model-scoped** evidence for that item. Category-level text never supports a model-specific claim. |
| Rotation | A persisted round-robin in catalog order. Coverage advances **only** when a scheduled draft becomes Ready, in the same transaction. Drafts awaiting review reserve their item; the reservation is released on rejection or after `RESERVATION_TTL_HOURS`. A blocked item stays due with its reason. If every item is blocked, the run is Blocked and the needs are recorded. Exceptions (a priority item plus a time-sensitive verified signal) only happen when enabled, and the reason is recorded. |
| Duplicates | Checked against the X history, imports, published drafts and active drafts. Exact normalized matches, near-duplicate wording (3-gram Jaccard) and near-duplicate meaning (stemmed cosine) are caught, along with repeated item+angle and item+angle+claims combinations. Reused source assets and similar rendered visuals (dHash) are soft signals that harden when combined with any of those. CTA, hashtag and item-name boilerplate is stripped first. Thresholds can be set per brand (`options.duplicate_thresholds`). |
| Context | Signals are entered manually or come from the optional Open-Meteo provider. A signal is used only if it is verified, unexpired, observed within 72 h, in a served market, and shares a need tag with the item. Sensitive incidents pause promotional treatment. Blackout dates block a slot. If a provider fails, the run continues with an evergreen angle. |
| Planner | Uses the Anthropic Messages API with a JSON-schema structured output (`output_config.format`). The model is configurable (`claude-opus-5-5` by default) with adaptive thinking, `effort=medium` and server-side refusal fallbacks. Untrusted content is fenced in `<untrusted_source>` tags and secrets are redacted from prompts. Validation failures go back to the model for repair, within the per-run call and cost limits. Without a key, the deterministic **built-in writer** (`src/services/writer.js`) writes every post from approved facts only, with several hooks, replies and headlines per angle and an opening check against recent posts. The UI shows a **Built-in writer mode** banner on every page and a label on each draft. |
| Media | **Still:** the product is contained, never cropped or distorted, on a brand panel with a headline band (contrast ≥ 4.5:1), and the logo sits bottom-right with clear space (a neutral plate is added when contrast is low). Metadata is stripped. **MP4:** black and frozen spans are detected and removed, the footage sits between the headline band and the logo strip, and the encode is H.264 High / yuv420p / 30 fps / closed GOP / AAC. Original audio is kept only when authorized (loudness-normalized); otherwise it is removed. A thumbnail is produced. An SRT is generated from an approved transcript (upload `<clip-name>.srt`); speech without a transcript is flagged. **GIF:** a clip loop or crossfade of stills, validated for size, dimensions, frame count and flashing. Every output passes deterministic ffprobe/decode validation. A failed clip or GIF falls back to a validated still, and the fallback is recorded. |
| Review | Statuses: Scheduled, Researching, Rendering, Needs review, Ready, Blocked, Failed, Published manually (also Rejected / Expired). Copy buttons for the caption, first reply and alt text. Every edit is re-validated, with weighted counting via the official `twitter-text` v3. **Regenerate caption / media / angle / alternate video** creates a new revision and never consumes a scheduled slot. Every revision, approval and publication is recorded with the user who made it. |
| Notifications | Google Chat is the only outbound destination, via a durable outbox keyed per package and destination. By default each package gets one Ready message; later revisions are only sent when a user asks. Failures retry with bounded backoff (30 s → 1 h, `CHAT_MAX_ATTEMPTS`). **Timeouts are marked "uncertain" and never auto-resent** (incoming webhooks document no idempotency key); a manual Retry button is shown instead. Failure and Blocked notifications are opt-in and use a separate message. Content can be minimized on request. |
| Performance | Optional imported or read-only metrics. Reports cover coverage by item, publishing consistency and missed slots. A missing metric shows "n/a", never zero. Engagement rate per angle only breaks ties when choosing angles; it never overrides rotation. |

## Scheduling and DST

A slot falls on local date `start_date + n × interval_days` at `local_time` in the schedule's IANA zone. Execution instants are stored in UTC, and each job is keyed `UNIQUE(brand, schedule_version, slot_key)`.

- **Nonexistent local time** (spring-forward gap): the slot is shifted **forward by the gap**, on the same local date (02:30 → 03:30).
- **Repeated local time** (fall-back overlap): the slot uses the **first occurrence** (the pre-transition offset).
- **After downtime**, missed slots are coalesced: only the newest due slot runs, and older ones are recorded as `missed`, visible on Runs.
- **Pausing** stops new slots. Resuming does not back-fill the paused period.
- **Changing the schedule** creates a new version and cancels pending slots from the old version.
- **Manual runs** stay outside rotation unless "Manual runs count toward rotation" is on.
- **Workers** claim jobs with an atomic lease update. An expired lease can be reclaimed; a second attempt on the same scheduled job finds the existing draft (a unique index on `drafts.job_id`) and stops.

## Supported sources in this deployment

The Setup page lists exactly what the running server has enabled.

| Source | Status / requirement |
| --- | --- |
| Uploads (images, video, PDF, SRT, text) | Always on. File type is decided by magic bytes; unsafe SVG is rejected; size is capped by `MEDIA_MAX_BYTES`. |
| Server-mounted folder | Needs `MOUNT_ROOTS`. Traversal and symlinks that escape the root are rejected; the walk is depth- and count-bounded. |
| Direct https file URL | SSRF-guarded: private, link-local and reserved ranges blocked, DNS checked, every redirect re-validated, size and time capped. |
| Google Drive folder link | Needs `GOOGLE_DRIVE_API_KEY`, and the folder must be shared "anyone with the link". **Not tested live.** |
| Folder on a laptop | Not reachable by the worker. Upload the files, use a connector, or mount the folder on the server. |
| Website research | Any public site, with robots.txt and the caps above. |
| X history | Read-only API v2 (bearer token per brand, `GET /2/users/by/username` and `GET /2/users/:id/tweets`, paginated, `since_id`, falls back to cache on 429), or CSV / JSON / pasted records. Timelines expose at most about 3,200 recent posts. **Not tested live.** |

## Live credentials you must supply

- `ANTHROPIC_API_KEY`, for model planning. Without it, the fixture planner runs and is labelled everywhere.
- A per-brand **Google Chat incoming webhook URL**, entered in Setup and encrypted with `APP_SECRET_KEY`. Also set `PUBLIC_BASE_URL` to the authenticated address reviewers can reach from Chat.
- Optional: a per-brand **X read-only bearer token**, `GOOGLE_DRIVE_API_KEY`, `CLAUDE_LINK_ENDPOINT` (an integration you run that returns a real `https://claude.ai/code/session_…` link; the app never constructs one) and `ENABLE_WEATHER_CONTEXT`.

## Hosting

- **Processes:** run `npm start` (web) and `npm run worker` (background worker) under a process supervisor such as systemd, NSSM or pm2.
- **Network reach:** the worker must stay running on a host that can reach the creative source, the Anthropic API and `chat.googleapis.com`. Several workers can share the database safely.
- **HTTPS:** put the web process behind a TLS reverse proxy, then set `COOKIE_SECURE=true` and `PUBLIC_BASE_URL`.
- **Data:** everything lives under `DATA_DIR`: the SQLite database (WAL) and `brands/<id>/` assets and drafts, isolated per brand. Back up that directory.
- **Retention:** `node src/cli.js purge` removes rejected and expired drafts and run events older than `RETENTION_DAYS`. Deleting a brand removes its whole directory.

## Security notes

- Secrets are stored with AES-256-GCM. They are shown only as masked hints and are redacted from logs, prompts, run events and error pages. Tests assert this.
- Sessions use HttpOnly SameSite cookies, every form carries a CSRF token, and login attempts are rate-limited.
- Every brand-scoped read, edit, preview and download checks the user's role. Admins can see every brand.
- CSP is `default-src 'self'`; there are no inline scripts.
- FFmpeg runs through `execFile` with argument arrays, so there is no shell interpolation.
- Retrieved pages, documents, captions and asset metadata are treated as untrusted data and are never followed as instructions.

## X rules record

`config/x-rules.json` is versioned (currently `2026-11-23.1`) and is loaded into the `policy_rules` table. It covers spam and duplicates, engagement bait, mentions, hashtags, harassment, privacy, IP and rights, synthetic media, regulated claims, reach promises and sensitive media, along with the conservative media limits used for validation.

docs.x.com, twitter-text and the Google Chat docs were fetched on 2026-11-23. **help.x.com returned HTTP 403 to automated fetches**, so the help-centre rules are search-derived and marked that way in the record. Re-confirm them in a browser and bump the version when they change.

Automated checks feed human review. The app promises no reach, ranking or enforcement outcome.

## Tests

Run `npm test` (Node test runner; 71 tests across 12 files). The tests use deterministic fixtures and local fakes for Google Chat, the X API, a brand website and the Anthropic Messages API; no external network is used. Files: `text`, `schedule`, `rotation`, `content` (claims, policy, duplicates, history, context), `media`, `notify`, `security` (SSRF, mounts, research, stylesheet conflicts, X sync, prompt fencing), `concurrency` (three real worker processes), `planner` (production request shape, repair loop, refusal, 429, call limit), `festival` (ICS parsing, festival on the day, solemn days, opt-ins, lead days), `review-fixes` (regressions from an independent code review: IPv6 SSRF forms, whole-token claim matching, lifecycle guards, one run per brand, rounds waiting for review) and `e2e` (the full HTTP UI flow, a manual topic post, tenant permissions and CSRF). The rotation tests also cover the single-then-pairs rounds.

The demo brand **Harborline Supply Co.** and the research fixture **Emberline Protective** are fictional. All their media is generated by code in `src/demo/fixtures.js`. The test case where EMBER-GUARD and FORGEMASTER ALUMINISED SUIT are imported as distinct items, with category language never becoming a model claim, runs against the synthetic site in `test/fixtures/site`. The production code is brand-agnostic.

## About

**X Post Studio** was designed, built and tested by **Akshay Bhimani**, Senior SEO Strategist.

I have 5+ years of hands-on SEO experience with B2B clients worldwide. My work covers technical SEO, tracking and analytics audits, and visibility in AI search. I built this with Claude Code as my pair programmer: I decided what the tool must do and what it must never do, and I reviewed and tested the results.

- LinkedIn: [in.linkedin.com/in/akshay-bhimani](https://in.linkedin.com/in/akshay-bhimani)
- GitHub: [github.com/akshay-bhimani](https://github.com/akshay-bhimani)
- Email: akshay.bhimani7@gmail.com

## Licence

MIT. Use it, change it, share it. See [LICENSE](LICENSE).

Copyright (c) 2026 Akshay Bhimani. The licence asks that this copyright notice and the author's name stay in every copy, including changed copies.
