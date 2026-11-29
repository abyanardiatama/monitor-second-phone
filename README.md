# Maujual Stock Monitor

A small personal website that shows which second-hand devices are **ready now** at any Maujual store (Mall Ambassador by default) and tracks their **price over time**.

- **Scraper** (`scripts/scrape.mjs`, Node 18+, no dependencies) has two modes:
  - `prices` runs **hourly** and downloads only the public catalogue (about 10 requests). It updates prices, removes sold-out units and adds new ones.
  - `stock` runs **every 6 hours**. It also checks which store has each unit ready (about 1,300 requests, paced gently) and cross-checks the product count against the public sitemap (a few extra requests).
- **Scheduler** (`.github/workflows/scrape.yml`): GitHub Actions runs both on a schedule and commits the data (free).
- **Website** (`public/`): static files with no build step, served by Vercel or Netlify, which redeploy after each data commit (free).

## Website features
- Store picker (remembers your choice). Shows **Ready now** stock, or also stock that arrives in 1–3 days.
- Device-type tabs (Phones, Tablets, Watches, Audio, Laptops) with counts for the chosen store.
- Search, brand, condition (Mulus / Standar / Ekonomis), price range, and sorting.
- Badges: ▼ price drop, ▲ price rise, *Lowest seen*, *New* (listed by Maujual in the last 14 days, from their own publish date; falls back to "new to this monitor" when that date is missing).
- Tap a unit to see its price-history chart and which stores have it ready.
- ★ Watchlist, saved in your browser.
- **Price-change calendar** (bottom of the page): daily price changes, with paydays (25th) and twin dates (12/12) highlighted, plus the time of day changes happen. It shows whether Maujual moves prices on special dates.
- A yellow banner appears if data is more than 12 hours old.

## Safety built in
| Risk | What happens |
|---|---|
| Maujual answers "forbidden" (403) or "too many requests" (429) | The run stops at once and **all requests pause**: 3 h the first time, then 12 h, 24 h and 48 h if blocks continue (`public/data/paused.json`). A clean run resets this. The site keeps the last good data. |
| Maujual changes its page layout or wording | If fewer than half the units show any store, or none is "ready", nothing is saved. |
| Bad or missing prices (under Rp 50,000 counts as a glitch) | Nothing is saved. |
| A one-off price glitch (30%+ of prices change in one run) | **Held back** and accepted only if it's still there on the next run, so a glitch never gets into the price history. Held runs send an alert that explains why (`public/data/pending.json`). |
| The catalogue suddenly halves | Held back, then accepted if it lasts 3 runs, so the check can never lock the monitor forever. |
| The catalogue crawl is cut short (returns far fewer products than the sitemap lists) | Held back until it looks complete on the next run, so a truncated crawl can't overwrite good data. Checked on `stock` runs only. |
| A few store checks fail during a scan | Those units keep their last known stores instead of disappearing for 6 hours. |
| The shop re-imports products with new IDs | Price history and the watchlist follow the product + variant, so nothing resets and nothing floods as "New". |
| Your store is renamed | The site finds it by name (e.g. "Ambasador" ≈ "Ambassador") and shows a notice. If the store is gone, it says so instead of silently switching. |
| A damaged data file | The run stops instead of starting over. See "Restore data" below. |
| Half-written files | Files are written to a temporary copy, checked, then swapped in. |
| You push while the bot runs | The bot rebases onto your change and retries its push up to 5 times over ~2.5 minutes. If your own push is rejected, run `git pull --rebase` and push again. |
| Any failed run | GitHub opens an issue labelled `scraper-alert` and emails you. It closes the issue automatically when a run works again. |
| A bad record reaches the website | It's skipped, so one bad unit can't break the page. All shop text is shown as plain text. |
| Repo growing too big | One unit per line, with "last seen" kept as a date, so a quiet run adds ~2 KB. An issue opens if the repo reaches 300 MB. |

Strict security headers (CSP and others) are set in `vercel.json` and `netlify.toml`. The site is marked `noindex`, so search engines don't list it.

**Being a good guest:** requests identify themselves honestly as this monitor, are paced (3 at a time with pauses), and stop on any "back off" signal. Keep the site's link private, since this is a personal tool. If Maujual ever asks you to stop, stop.

## Deploy (about 10 minutes, all free)
1. **GitHub:** in the repo, go to **Settings → Actions → General → Workflow permissions**, choose **Read and write permissions**, and click Save. Then open **Actions → Update stock & prices → Run workflow** (mode: stock) to check that it works.
2. **Vercel:** go to **Add New… → Project**, import the repo, set the framework preset to **Other**, leave the build command empty, and click **Deploy**. The output directory `public` is already set in `vercel.json`.
   *Or Netlify:* go to **Add new site → Import an existing project**. Settings come from `netlify.toml`.
3. Optional: in Vercel, **Settings → Deployment Protection** can put the site behind a login or password, depending on your plan.

GitHub sends emails about issues to your account address. Check **Settings → Notifications** on GitHub if alerts don't arrive.

## Free-tier usage
- **GitHub Actions:** 24 price runs (about 30 s each) plus 4 stock runs (about 5 min each) a day comes to roughly 15–20 minutes a day. That's free on a public repo and within the 2,000 free minutes a month on a private one.
- **Vercel or Netlify:** up to about 28 small redeploys a day, well under the limits. There's no build step.
- To change timings, edit the two `cron` lines in the workflow. Times are UTC (WIB = UTC+7).

## Run locally
```bash
node scripts/scrape.mjs stock public/data    # full scan, ~5 min
node scripts/scrape.mjs prices public/data   # price check, ~15 s
npx serve public
```

## Repo size
Data files store one unit per line. "Last seen" is kept as a date, so a run only rewrites lines that really changed. A quiet hourly run adds about 2 KB to the repo, and a stock scan adds a few KB more for units that moved between stores. That's roughly **20–40 MB a year**, far below GitHub's comfort limit of about 1 GB. Price history also prunes itself: units sold out for 60 days and price changes older than about 13 months are dropped.

Each stock run checks the repo size and opens a `repo-size` issue at 300 MB. If that ever happens, trim old history by starting a fresh repo from the current files (`git checkout --orphan fresh && git commit -am "fresh start"`, then force-push). Your current data stays, and only old commits are dropped.

## Restore data
Every version of the data is in git. To restore a damaged file from the previous commit:
```bash
git checkout HEAD~1 -- public/data/history.json
git commit -m "restore history" && git push
```
To end a 24-hour pause early (only if you're sure the block is over), delete `public/data/paused.json` and push.

## How "ready" is decided
Each unit's store list on the Maujual site shows one of two notes:
- **"Siap kamu pickup sekarang juga"**: in that store now, shown as **Ready now**.
- **"Bayar sekarang, pickup dalam 1–3 hari kerja"**: sent there first, shown as **1–3 days**.

Device types come from Maujual's own `Collection-*` tags on each product (its real taxonomy), not from guessing the name. Earbuds and headphones carry no such tag, so they're matched by name and shown as Audio.

Each unit also records Maujual's own listing date (`published_at`), which drives the *New* badge and the "newest" sort. The shop's `updated_at` and the sitemap's `lastmod` are deliberately ignored for change detection — Maujual bulk-bumps them on every product at once, so they carry no real signal.
