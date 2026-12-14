# Setup guide (no coding needed)

This guide takes about 10 minutes. You fill in your brand details **once**. After that, X Post Studio prepares a ready-to-post X (Twitter) package on your schedule: caption, first reply, and an image or video. You review it, copy, download and post.

---

## 1. Install Node.js (one time)

1. Go to **https://nodejs.org** and download the **LTS** version, 22 or newer.
2. Run the installer and keep clicking **Next**.

To check it worked, open **Terminal** (Mac) or **PowerShell** (Windows) and type:

```
node --version
```

You should see `v22…` or higher.

## 2. Get the project

**From GitHub:** click the green **Code** button → **Download ZIP**, and unzip it.
**Or from the zip you were given:** unzip `x-post-studio.zip`.

Open Terminal or PowerShell **inside the unzipped folder**:
- **Windows:** open the folder, click the address bar, type `powershell` and press Enter.
- **Mac:** right-click the folder → **New Terminal at Folder**.

## 3. Install and set up (one time)

Copy these lines one at a time and press Enter after each:

```
npm install
```
```
npm run setup
```

`npm run setup` asks three short questions:

| Question | What to type | Why it's asked |
| --- | --- | --- |
| Admin username | Press Enter for `admin`, or type your own | This is the login for the app |
| Admin password | Type one (8+ characters), or press Enter to get one made for you | Keeps your brand data private |
| Anthropic API key | Press Enter to skip | Optional: lets AI write the captions. Without it, a built-in writer uses your own facts |

Want to try it with a sample brand first? Run `npm run setup -- --demo` instead.

## 4. Start the app

```
npm run app
```

Leave this window open: it runs the website and the background worker that makes posts on schedule. Then open **http://127.0.0.1:3000** in your browser and sign in.

> Posts are only prepared while this window is open and the computer is awake. For truly hands-off posting, run it on an always-on computer or a small server (see "Keep it running" below).

## 5. The one-time setup screen

The **Setup** page walks you through 7 short sections. Every question shows:
- **Required**: needed before automatic posting can start.
- **Optional but helps**: improves the quality of your posts.
- a one-line note explaining why it's asked.

Most questions are dropdowns; pick **Other…** to type your own answer.

| Section | What you do | Required? |
| --- | --- | --- |
| 1. About your brand | Name, website, industry, customers, language, time zone, tone; tick the holiday calendars you celebrate | Required |
| 2. Your logo | Upload your logo (PNG or SVG) | Required (or tick "use my brand name as text") |
| 3. Products, services and photos | Click **Read my website**. It finds your products, blog articles, facts and photos. Upload extra photos or videos if you like | Required: at least one product with a fact and a photo |
| 4. How often to post | Every day, every 2 or 3 days, weekly, or Other; the time; the start date | Required |
| 5. Past X posts | Tick "start anyway", or upload or paste old posts so nothing is repeated | Required: either option |
| 6. Google Chat | Paste a webhook link to get a message when each post is ready | Optional but helps |
| 7. What kind of posts | Pairs, festival greetings, videos, hashtags, words to avoid | Optional (sensible defaults are on) |

When the checklist at the top is all ticked, click **Start automatic posting**.

### How to get a Google Chat webhook (optional)

1. In Google Chat, open the space where you want the messages.
2. Click the space name, then **Apps & integrations**, then **Webhooks**, then **Add webhook**.
3. Give it a name, such as "X posts", and click **Save**.
4. Copy the link and paste it in section 6. Click **Send a test message** to check it works.

## 6. Every day after that

1. You get a Google Chat message (or open **Drafts**) when a post is ready. It shows the date and post heading.
2. Open the post, and click **Download** to save the image or video.
3. Click **Copy caption**, paste it into X, and attach the downloaded file. Post it.
4. Click **Copy first reply** and post it as a reply to your own post.
5. Optional: paste the live post link into **Mark published**, so the tool remembers it and never repeats it.

**Want a post about something specific?** On the **Drafts** page, open **Create a post about any topic now**. Type a heading and a few points, add as many photos or videos as you like, and click **Create post**.

**Pause, resume or post now:** use the buttons at the top of **Setup**.

## What the tool does on its own

- **Post order:** each product or service gets its own post in turn. Then related ones are posted together as pairs, then single posts again, and so on.
- **Blog articles** from your website are mixed in.
- **Festival and holiday greetings:** posted on the day for the countries you picked. Never on days of mourning.
- **No repeats:** wording and images are checked against earlier posts.
- **No made-up claims:** certifications, ratings, prices and guarantees are only used if your own pages show them and you approved them.
- **X rules:** posts are checked for spam patterns, too many hashtags, unapproved links and banned words.
- **Your brand:** your logo, colours and fonts appear on every image.

## Keep it running (optional, for hands-off posting)

On a computer or server that's always on:
- **pm2** (any OS): run `npm install -g pm2`, then `pm2 start src/run-all.js --name x-post-studio`, then `pm2 save`.
- **Windows:** use Task Scheduler, or NSSM, to run `npm run app` at startup.

If other people need to open the draft links from Google Chat, set `PUBLIC_BASE_URL` in the `.env` file to an address they can reach.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| `node` is not recognised | Install Node.js (step 1), then open a new terminal window |
| Page won't open | Make sure `npm run app` is still running; open http://127.0.0.1:3000 |
| Forgot the password | Run `npm run setup` again; it resets the admin password |
| "Start automatic posting" is greyed out | Finish the items marked **Required** in the checklist |
| A post says "Needs review" | Open it: the **Editorial checks** box says exactly why (for example a claim with no proof). Edit it, or click **Regenerate** |
| No Chat message arrived | Section 6 → **Send a test message**. Check the webhook link |

---

**Built by Akshay Bhimani - Senior SEO Strategist.**
