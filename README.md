# Maujual Stock Monitor

A small website that shows which second-hand phones are **ready now** at any Maujual store (Mall Ambassador by default) and tracks their **price over time**.

- **Scraper** (`scripts/scrape.mjs`): reads the public catalogue of shop.maujual.com, checks store stock for every in-stock variant, and saves `public/data/latest.json` and `public/data/history.json`. It needs no dependencies, only Node 18+.
- **Scheduler** (`.github/workflows/scrape.yml`): GitHub Actions runs the scraper every 3 hours and commits the new data (free).
- **Website** (`public/index.html`): one static page with no build step. Vercel or Netlify serves it and redeploys after each data commit (free tier).

## Website features
- Store picker (remembers your choice). Shows **Ready now** stock, or also stock that arrives in 1–3 days.
- Device type tabs: Phones, Tablets, Watches, Audio and Laptops, with counts for the chosen store. Types come from the shop's own category tags; untagged earbuds and headphones count as Audio.
- Search, brand, condition (Mulus / Standar / Ekonomis), price range, and sorting.
- Badges: ▼ price drop, ▲ price rise, *Lowest seen*, *New* (arrived in the last 48 h).
- Tap a unit to see its price-history chart and which stores have it ready.
- ★ Watchlist, saved in your browser.

## Deploy (about 10 minutes, all free)

### 1. Push to GitHub
```bash
git init && git add . && git commit -m "Maujual stock monitor"
git branch -M main
git remote add origin https://github.com/abyanardiatama/monitor-second-phone.git
git push -u origin main
```
In the repo, go to **Settings → Actions → General → Workflow permissions**, choose **Read and write permissions**, and click Save. The scheduler needs this to commit data.

Then open the **Actions** tab, select **Update stock & prices**, and click **Run workflow** once to check that it works.

### 2a. Host on Vercel
1. Go to vercel.com → **Add New… → Project** and import the repo.
2. Framework preset: **Other**. Leave Build Command empty. Output Directory: `public` (already set in `vercel.json`).
3. Click **Deploy**. Each data commit redeploys the site automatically.

### 2b. Or host on Netlify
1. Go to app.netlify.com → **Add new site → Import an existing project** and pick the repo.
2. Leave the build command empty and set the publish directory to `public` (already set in `netlify.toml`).
3. Click **Deploy**.

Only use one of the two hosts.

## Free-tier notes
- **GitHub Actions:** each run takes about 1–2 minutes. Eight runs a day is roughly 400–500 minutes a month. That's unlimited on a public repo and within the 2,000 free minutes on a private one.
- **Vercel Hobby / Netlify Free:** the site has no build step, so a redeploy takes seconds. Eight a day is well under both limits.
- To change how often it runs, edit the `cron` line in `.github/workflows/scrape.yml`. Times are in UTC (WIB = UTC+7). Hourly is `0 * * * *`.
- GitHub pauses scheduled workflows in repos with no activity for 60 days. The bot's data commits normally keep the repo active, but if it ever pauses, re-enable it from the Actions tab.

## Run locally
```bash
node scripts/scrape.mjs public/data   # ~1 minute
npx serve public                      # open the printed URL
```

## How "ready" is decided
Each variant's store list on the Maujual site shows one of two notes:
- **"Siap kamu pickup sekarang juga"**: the unit is in that store now, so it counts as **Ready now**.
- **"Bayar sekarang, pickup dalam 1–3 hari kerja"**: it has to be sent there first, so it counts as **1–3 days**.

Price history records a point only when a variant's price changes. It keeps variants for 60 days after they sell out.
