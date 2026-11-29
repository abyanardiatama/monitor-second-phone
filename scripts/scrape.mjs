// Maujual stock & price monitor — scraper
//
//   node scripts/scrape.mjs prices [outDir]   catalogue only (~10 requests): prices, sold-out, new units
//   node scripts/scrape.mjs stock  [outDir]   full scan: + which store has each unit ready (~1,300 requests)
//
// Output in outDir (default public/data):
//   latest.json   current in-stock units and where they are
//   history.json  per-unit price points (a point only when the price changes)
//   changes.json  log of every price change, for spotting date patterns
//
// Safety rules: it never saves data that looks wrong, never silently resets
// history, and stops at once if the shop answers "forbidden" or "too many requests".
// Node 18+, no dependencies.

import fs from "node:fs/promises";
import path from "node:path";

const BASE = process.env.MAUJUAL_BASE || "https://shop.maujual.com";
const MODE = process.argv[2];
const OUT = path.resolve(process.argv[3] || "public/data");
const CONCURRENCY = Number(process.env.CONCURRENCY || 3);
const PAUSE_MS = Number(process.env.PAUSE_MS || 250);  // per worker, between requests
const HISTORY_KEEP_DAYS = 60;   // forget units sold out longer than this
const CHANGES_KEEP_DAYS = 400;  // keep a bit over a year of price changes
const USER_AGENT =
  "maujual-stock-monitor/1.1 (personal, non-commercial; +https://github.com/abyanardiatama/monitor-second-phone)";

if (!["prices", "stock"].includes(MODE)) {
  console.error("Usage: node scripts/scrape.mjs <prices|stock> [outDir]");
  process.exit(64);
}

// ---------------------------------------------------------------- fetching

class Blocked extends Error {}
let blocked = null; // once set, every worker stops

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, type = "json") {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (blocked) throw blocked;
    let res;
    try {
      res = await fetch(url, {
        headers: { "user-agent": USER_AGENT, accept: type === "json" ? "application/json" : "text/html" },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (e) {
      if (attempt === 2) throw new Error(`${url}: ${e.message}`);
      await sleep(2000 * (attempt + 1));
      continue;
    }
    // The shop is telling us to back off: stop the whole run, don't retry.
    if (res.status === 403 || res.status === 429) {
      blocked = new Blocked(`Shop answered HTTP ${res.status} for ${url}. Stopping this run; no data saved.`);
      throw blocked;
    }
    if (res.status >= 500) {
      if (attempt === 2) throw new Error(`${url}: HTTP ${res.status}`);
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return type === "json" ? res.json() : res.text();
  }
}

async function fetchCatalogue() {
  const products = [];
  for (let page = 1; page <= 60; page++) {
    const data = await get(`${BASE}/products.json?limit=250&page=${page}`);
    if (!data || !Array.isArray(data.products)) throw new Error("Catalogue response has an unexpected shape.");
    if (!data.products.length) break;
    products.push(...data.products);
    await sleep(PAUSE_MS);
  }
  return products;
}

async function pool(items, n, fn) {
  const results = new Array(items.length);
  let next = 0, done = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (next < items.length && !blocked) {
      const i = next++;
      try { results[i] = await fn(items[i]); }
      catch (e) { if (e instanceof Blocked) return; results[i] = { error: e.message }; }
      if (++done % 250 === 0) console.log(`  ${done}/${items.length}`);
      await sleep(PAUSE_MS);
    }
  }));
  if (blocked) throw blocked;
  return results;
}

// ---------------------------------------------------------------- parsing

const decode = (s) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
   .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
const strip = (s) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// Shopify "pickup-availability" section → {store: "ready" | "transfer" | "none"}
function parseStores(html) {
  const out = {};
  const re = /<h3[^>]*>([\s\S]*?)<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(html))) {
    const name = strip(m[1]);
    const note = strip(m[2]).toLowerCase();
    if (!name || name.length > 80) continue;
    // "Siap kamu pickup sekarang juga" = in the store now
    // "Bayar sekarang, pickup dalam 1–3 hari kerja" = sent there first
    out[name] = note.includes("siap") || note.includes("sekarang juga") ? "ready"
      : note.includes("hari kerja") || note.includes("ada stok") ? "transfer"
      : "none";
  }
  return out;
}

const TAG_CATEGORY = {
  "Collection-Smartphone": "Phone",
  "Collection-Tablets": "Tablet",
  "Collection-Smartwatches": "Smartwatch",
  "Collection-Laptops": "Laptop",
};
function category(p) {
  for (const t of p.tags || []) if (TAG_CATEGORY[t]) return TAG_CATEGORY[t];
  const s = String(p.title).toLowerCase();
  if (/airpods|buds|earbud|openrun|openfit|opendots|quietcomfort|headphone|ultra open/.test(s)) return "Audio";
  if (/watch|band\b/.test(s)) return "Smartwatch";
  if (/\bpad\b|tab\b|ipad|matepad/.test(s)) return "Tablet";
  return "Other";
}

const validPrice = (n) => Number.isFinite(n) && n > 0 && n < 1e9;

function unitFrom(p, v) {
  return {
    id: v.id,
    product: String(p.title),
    handle: String(p.handle),
    brand: String(p.product_type || p.vendor || ""),
    category: category(p),
    variant: String(v.title),
    price: Math.round(Number(v.price)),
  };
}

// ---------------------------------------------------------------- files

async function readJson(file, fallback) {
  let text;
  try { text = await fs.readFile(file, "utf8"); }
  catch (e) { if (e.code === "ENOENT") return fallback; throw e; }
  try { return JSON.parse(text); }
  catch {
    // Never start over silently: a broken file must be looked at (restore it from git).
    throw new Error(`${path.basename(file)} is not valid JSON. Not touching it. Restore it with: git checkout HEAD~1 -- ${path.relative(process.cwd(), file)}`);
  }
}

// One record per line, so git stores small diffs instead of a new copy every run.
function linesJson(head, key, rows) {
  const h = JSON.stringify(head);
  const body = Array.isArray(rows)
    ? "[\n" + rows.map((r) => JSON.stringify(r)).join(",\n") + "\n]"
    : "{\n" + Object.entries(rows).map(([k, v]) => JSON.stringify(k) + ":" + JSON.stringify(v)).join(",\n") + "\n}";
  return (h === "{}" ? "{" : h.slice(0, -1) + ",") + JSON.stringify(key) + ":" + body + "}\n";
}

// Write to a temp file, check it parses, then swap it in: no half-written files.
async function safeWrite(file, text) {
  JSON.parse(text);
  const tmp = file + ".tmp";
  await fs.writeFile(tmp, text);
  JSON.parse(await fs.readFile(tmp, "utf8"));
  await fs.rename(tmp, file);
}

// ---------------------------------------------------------------- main

async function main() {
  const now = new Date().toISOString();
  await fs.mkdir(OUT, { recursive: true });
  const files = {
    latest: path.join(OUT, "latest.json"),
    history: path.join(OUT, "history.json"),
    changes: path.join(OUT, "changes.json"),
  };
  // If the shop told us to back off recently, don't ask again until the pause ends.
  files.pause = path.join(OUT, "paused.json");
  const pause = await readJson(files.pause, null);
  if (pause?.until && new Date(pause.until) > new Date()) {
    console.log(`Paused until ${pause.until} (${pause.reason}). Making no requests.`);
    return;
  }
  // Read everything first, so a broken file stops the run before any request is made.
  const prev = await readJson(files.latest, null);
  const history = await readJson(files.history, { variants: {} });
  const changes = await readJson(files.changes, { changes: [] });
  if (!history.variants || typeof history.variants !== "object") throw new Error("history.json has an unexpected shape.");
  if (!Array.isArray(changes.changes)) throw new Error("changes.json has an unexpected shape.");

  let mode = MODE;
  if (mode === "prices" && !(prev && Array.isArray(prev.items) && prev.stores)) {
    console.log("No previous stock data yet, so running a full stock scan instead.");
    mode = "stock";
  }

  console.log(`[${mode}] Fetching catalogue…`);
  const products = await fetchCatalogue();
  if (prev?.productCount && products.length < prev.productCount * 0.5)
    throw new Error(`Catalogue shrank from ${prev.productCount} to ${products.length} products. Looks wrong; not saving.`);
  if (products.length === 0) throw new Error("Catalogue is empty. Not saving.");

  const available = new Map();
  let invalid = 0;
  for (const p of products)
    for (const v of p.variants || [])
      if (v.available) {
        const u = unitFrom(p, v);
        if (validPrice(u.price)) available.set(v.id, u);
        else invalid++;
      }
  if (invalid > Math.max(5, available.size * 0.05))
    throw new Error(`${invalid} in-stock units have no valid price. Looks wrong; not saving.`);
  console.log(`${products.length} products, ${available.size} in-stock units (${invalid} skipped: bad price).`);

  let stores, items, stockCheckedAt;

  if (mode === "stock") {
    const jobs = [...available.values()];
    console.log(`Checking stores for ${jobs.length} units (${CONCURRENCY} at a time)…`);
    const results = await pool(jobs, CONCURRENCY, (u) =>
      get(`${BASE}/variants/${u.id}/?section_id=pickup-availability`, "text").then(parseStores));

    const failed = results.filter((r) => r?.error).length;
    const withStores = results.filter((r) => r && !r.error && Object.keys(r).length).length;
    if (failed > jobs.length * 0.1) throw new Error(`${failed} store checks failed. Not saving.`);
    // If the shop changed its page layout, the parse finds nothing: don't wipe the site.
    if (withStores < jobs.length * 0.5)
      throw new Error(`Only ${withStores} of ${jobs.length} units showed any store. The page layout may have changed. Not saving.`);

    const storeSet = new Set();
    results.forEach((r) => r && !r.error && Object.keys(r).forEach((s) => storeSet.add(s)));
    stores = [...storeSet].sort();
    const idx = Object.fromEntries(stores.map((s, i) => [s, i]));
    if (!results.some((r) => r && !r.error && Object.values(r).includes("ready")))
      throw new Error("No unit is ready at any store. The wording may have changed. Not saving.");

    items = [];
    jobs.forEach((u, i) => {
      const r = results[i];
      if (!r || r.error) return;
      const names = Object.keys(r);
      items.push({
        ...u,
        ready: names.filter((s) => r[s] === "ready").map((s) => idx[s]),
        transfer: names.filter((s) => r[s] === "transfer").map((s) => idx[s]),
      });
    });
    stockCheckedAt = now;
    console.log(`Stores: ${stores.length}. Units with store info: ${items.length} (${failed} failed).`);
  } else {
    // prices: keep last store info, update prices, drop sold-out units, add new ones
    stores = prev.stores;
    stockCheckedAt = prev.stockCheckedAt || prev.updatedAt;
    const old = new Map(prev.items.map((i) => [i.id, i]));
    items = [];
    for (const [id, u] of available) {
      const o = old.get(id);
      items.push({ ...u, ready: o ? o.ready : [], transfer: o ? o.transfer : [], ...(o ? {} : { pending: true }) });
    }
    const gone = prev.items.filter((i) => !available.has(i.id)).length;
    console.log(`Sold out since last run: ${gone}. New, waiting for next stock scan: ${items.filter((i) => i.pending).length}.`);
  }

  // ---- price history and change log
  const cutoffLog = Date.now() - CHANGES_KEEP_DAYS * 864e5;
  let changed = 0;
  for (const it of items) {
    const key = String(it.id);
    const h = history.variants[key] || { firstSeen: now, points: [] };
    const last = h.points[h.points.length - 1];
    if (!last || last[1] !== it.price) {
      if (last) {
        changes.changes.push([now, it.id, last[1], it.price, it.product, it.variant]);
        changed++;
      }
      h.points.push([now, it.price]);
    }
    // Day precision on purpose: the line then changes once a day, not every run,
    // which keeps git's copy of this file from growing hourly.
    h.lastSeen = now.slice(0, 10);
    history.variants[key] = h;
  }
  const keep = Date.now() - HISTORY_KEEP_DAYS * 864e5;
  for (const [k, h] of Object.entries(history.variants))
    if (new Date(h.lastSeen).getTime() < keep) delete history.variants[k];
  changes.changes = changes.changes.filter((c) => new Date(c[0]).getTime() >= cutoffLog);
  console.log(`Price changes this run: ${changed}.`);

  for (const it of items) {
    const prices = history.variants[String(it.id)].points.map((p) => p[1]);
    it.firstSeen = history.variants[String(it.id)].firstSeen;
    it.prevPrice = prices.length > 1 ? prices[prices.length - 2] : null;
    it.lowest = Math.min(...prices);
    it.highest = Math.max(...prices);
  }
  items.sort((a, b) => a.id - b.id);

  const sortedHistory = Object.fromEntries(Object.entries(history.variants).sort(([a], [b]) => a.localeCompare(b)));
  await safeWrite(files.history, linesJson({ updatedAt: now }, "variants", sortedHistory));
  await safeWrite(files.changes, linesJson({ updatedAt: now, trackingSince: changes.trackingSince || now }, "changes", changes.changes));
  await safeWrite(files.latest, linesJson(
    { updatedAt: now, stockCheckedAt, productCount: products.length, stores }, "items", items));
  await fs.rm(files.pause, { force: true });
  console.log(`Saved ${items.length} units.`);
}

const PAUSE_HOURS = 24;
main().catch(async (e) => {
  console.error("\nRUN STOPPED: " + e.message);
  if (e instanceof Blocked) {
    // Back off for a day: the next runs make no requests at all until then.
    const until = new Date(Date.now() + PAUSE_HOURS * 3600e3).toISOString();
    await safeWrite(path.join(OUT, "paused.json"),
      JSON.stringify({ since: new Date().toISOString(), until, reason: e.message }) + "\n").catch(() => {});
    console.error(`Pausing all requests for ${PAUSE_HOURS} h (until ${until}).`);
    process.exit(2);
  }
  process.exit(1);
});
