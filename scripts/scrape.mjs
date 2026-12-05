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

// The sitemap lists every published product. Its lastmod is bulk-updated (useless as a
// change signal), but the headcount is an independent check that our crawl wasn't cut
// short. Best effort: if the sitemap can't be read, the caller just skips the check.
async function sitemapProductCount() {
  const index = await get(`${BASE}/sitemap.xml`, "text");
  // The index lists the default-locale product sitemaps AND localized copies of the
  // same products (…/en/sitemap_products_1.xml). Keep one file per base name so we
  // don't fetch the duplicates, and count distinct product handles so any remaining
  // locale overlap can't inflate the total.
  const seen = new Set();
  const maps = [...index.matchAll(/<loc>\s*([^<\s]*sitemap_products_[^<\s]*)\s*<\/loc>/g)]
    .map((m) => decode(m[1]))
    .filter((u) => { const base = u.split("?")[0].split("/").pop(); return seen.has(base) ? false : seen.add(base); });
  if (!maps.length) return null;
  const handles = new Set();
  for (const u of maps) {
    const xml = await get(u, "text");
    for (const m of xml.matchAll(/<loc>[^<]*\/products\/([^<?#]+)/g)) handles.add(m[1]);
    await sleep(PAUSE_MS);
  }
  return handles.size;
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

// Maujual tags every product with its own device grouping, e.g. "Collection-Smartphone"
// or "Collection-Tablets". That's the shop's real taxonomy, already in the catalogue, so
// we read it straight instead of guessing from the name. Earbuds are the one line that
// carries no such tag, so they (and anything untagged) fall back to the name.
const BUCKETS = [
  [/smartphone|handphone|\bhp\b|\bphone\b|\bponsel\b/i, "Phone"],
  [/smartwatch|\bwatch\b|\bband\b|garmin/i, "Smartwatch"],
  [/tablet|ipad|matepad|honor ?pad|\bpad\b|\btab\b/i, "Tablet"],
  [/laptop|macbook|notebook/i, "Laptop"],
  [/airpod|earbud|headphone|headset|\bbuds\b|\btws\b|openrun|openfit|opendots|openswim|shokz|quietcomfort|speaker|\baudio\b/i, "Audio"],
];
function bucket(text) {
  for (const [re, name] of BUCKETS) if (re.test(text)) return name;
  return null;
}
function category(p) {
  // the shop's own tag wins: "Collection-Smartwatches" -> Smartwatch
  for (const t of p.tags || [])
    if (typeof t === "string" && t.startsWith("Collection-")) {
      const b = bucket(t.slice(11));
      if (b) return b;
    }
  // untagged (mostly earbuds): read the name, type and brand
  return bucket(`${p.title} ${p.product_type || ""} ${p.vendor || ""}`) || "Other";
}

// Cheapest real unit is ~Rp 450k; under Rp 50k is a listing glitch, not a price.
const validPrice = (n) => Number.isFinite(n) && n >= 50_000 && n < 1e9;

function unitFrom(p, v) {
  return {
    id: v.id,
    product: String(p.title),
    handle: String(p.handle),
    brand: String(p.product_type || p.vendor || ""),
    category: category(p),
    variant: String(v.title),
    price: Math.round(Number(v.price)),
    // When Maujual first listed this product (day precision, to keep diffs small).
    // Reliable, unlike updated_at, which the shop bulk-bumps on every product at once.
    listedAt: String(p.published_at || p.created_at || "").slice(0, 10) || null,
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

// ---------------------------------------------------------------- guards

// Some changes are only accepted once they've been seen on several runs in a row,
// so a one-off glitch on the shop's side can't overwrite good data.
class Held extends Error {}
async function confirmOrHold(file, pending, kind, needed, detail, now) {
  const p = pending?.kind === kind
    ? { ...pending, count: pending.count + 1, detail }
    : { kind, count: 1, since: now, detail };
  if (p.count >= needed) return true;
  await safeWrite(file, JSON.stringify(p) + "\n");
  throw new Held(`Held back: ${detail}. This is check ${p.count} of ${needed}; it's accepted if it is still like this on the next ${needed - p.count} run(s).`);
}

const PAUSE_STEPS_H = [3, 12, 24, 48]; // repeated blocks pause for longer each time

// ---------------------------------------------------------------- main

async function main() {
  const now = new Date().toISOString();
  await fs.mkdir(OUT, { recursive: true });
  const files = {
    latest: path.join(OUT, "latest.json"),
    history: path.join(OUT, "history.json"),
    changes: path.join(OUT, "changes.json"),
    pause: path.join(OUT, "paused.json"),
    pending: path.join(OUT, "pending.json"),
  };
  // If the shop told us to back off recently, don't ask again until the pause ends.
  const pause = await readJson(files.pause, null);
  if (pause?.until && new Date(pause.until) > new Date()) {
    console.log(`Paused until ${pause.until} (block #${pause.strikes || 1}: ${pause.reason}). Making no requests.`);
    return;
  }
  // Read everything first, so a broken file stops the run before any request is made.
  const prev = await readJson(files.latest, null);
  const history = await readJson(files.history, { variants: {} });
  const changes = await readJson(files.changes, { changes: [] });
  const pending = await readJson(files.pending, null);
  if (!history.variants || typeof history.variants !== "object") throw new Error("history.json has an unexpected shape.");
  if (!Array.isArray(changes.changes)) throw new Error("changes.json has an unexpected shape.");

  let mode = MODE;
  if (mode === "prices" && !(prev && Array.isArray(prev.items) && prev.stores)) {
    console.log("No previous stock data yet, so running a full stock scan instead.");
    mode = "stock";
  }

  console.log(`[${mode}] Fetching catalogue…`);
  const products = await fetchCatalogue();
  if (products.length === 0) throw new Error("Catalogue is empty. Not saving.");
  // A sudden halving is probably a glitch, but if it lasts 3 runs it's real: accept it then,
  // so this check can never lock the monitor forever.
  if (prev?.productCount && products.length < prev.productCount * 0.5)
    await confirmOrHold(files.pending, pending, "catalogue-shrink", 3,
      `catalogue shrank from ${prev.productCount} to ${products.length} products`, now);

  // Independent headcount from the sitemap (stock runs only, to keep the hourly run light).
  // If our catalogue is far shorter than the sitemap, the crawl was probably cut short.
  if (mode === "stock") {
    let siteCount = null;
    try { siteCount = await sitemapProductCount(); }
    catch (e) { if (e instanceof Blocked) throw e; console.log(`Sitemap headcount skipped: ${e.message}`); }
    if (siteCount && products.length < siteCount * 0.8)
      await confirmOrHold(files.pending, pending, "catalogue-incomplete", 2,
        `catalogue has ${products.length} products but the sitemap lists ${siteCount}; the crawl may be cut short`, now);
    else if (siteCount) console.log(`Sitemap lists ${siteCount} products; catalogue has ${products.length}.`);
  }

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
  const other = [...available.values()].filter((u) => u.category === "Other").length;
  if (other > available.size * 0.5)
    console.log(`Warning: ${other} units have no device type. The shop's category tags may have changed.`);

  // ---- carry price history across re-imported products (new ID, same product + variant)
  const keyOf = (u) => `${u.handle}|${u.variant}`;
  const orphanByKey = new Map();
  for (const [id, h] of Object.entries(history.variants))
    if (h.k && !available.has(Number(id))) orphanByKey.set(h.k, id);
  let carried = 0;
  for (const u of available.values()) {
    const id = String(u.id);
    if (history.variants[id]) continue;
    const old = orphanByKey.get(keyOf(u));
    if (old) { history.variants[id] = history.variants[old]; delete history.variants[old]; orphanByKey.delete(keyOf(u)); carried++; }
  }
  if (carried) console.log(`Matched ${carried} units that came back with new IDs; their price history was kept.`);

  // ---- mass price change guard: a third of all prices moving in one run is more
  // likely a glitch than real; only accept it if it's still there next run.
  let tracked = 0, moving = 0;
  for (const u of available.values()) {
    const h = history.variants[String(u.id)];
    const last = h?.points?.[h.points.length - 1];
    if (!last) continue;
    tracked++;
    if (last[1] !== u.price) moving++;
  }
  if (moving >= 30 && moving > tracked * 0.3)
    await confirmOrHold(files.pending, pending, "mass-price-change", 2,
      `${moving} of ${tracked} prices (${Math.round((moving / tracked) * 100)}%) changed in one run`, now);

  let stores, items, stockCheckedAt;
  const prevById = new Map((prev?.items || []).map((i) => [i.id, i]));
  const prevNames = (o, kind) => (o?.[kind] || []).map((i) => prev.stores[i]).filter(Boolean);

  if (mode === "stock") {
    const jobs = [...available.values()];
    console.log(`Checking stores for ${jobs.length} units (${CONCURRENCY} at a time)…`);
    const results = await pool(jobs, CONCURRENCY, (u) =>
      get(`${BASE}/variants/${u.id}/?section_id=pickup-availability`, "text").then(parseStores));

    const failed = results.filter((r) => r?.error).length;
    const withStores = results.filter((r) => r && !r.error && Object.keys(r).length).length;
    if (failed > jobs.length * 0.1) throw new Error(`${failed} store checks failed. Not saving.`);
    // If the shop changed its page layout, the parse finds nothing: don't wipe the site.
    if (withStores < (jobs.length - failed) * 0.5)
      throw new Error(`Only ${withStores} of ${jobs.length} units showed any store. The page layout may have changed. Not saving.`);
    if (!results.some((r) => r && !r.error && Object.values(r).includes("ready")))
      throw new Error("No unit is ready at any store. The wording may have changed. Not saving.");

    // A unit whose check failed keeps its last known stores instead of vanishing for 6 hours.
    const named = jobs.map((u, i) => {
      const r = results[i];
      if (r && !r.error) {
        const names = Object.keys(r);
        return { ready: names.filter((s) => r[s] === "ready"), transfer: names.filter((s) => r[s] === "transfer") };
      }
      const o = prevById.get(u.id);
      return o ? { ready: prevNames(o, "ready"), transfer: prevNames(o, "transfer"), carried: true } : { ready: [], transfer: [], pending: true };
    });
    const storeSet = new Set();
    named.forEach((n) => [...n.ready, ...n.transfer].forEach((s) => storeSet.add(s)));
    stores = [...storeSet].sort();
    const idx = Object.fromEntries(stores.map((s, i) => [s, i]));
    items = jobs.map((u, i) => ({
      ...u,
      ready: named[i].ready.map((s) => idx[s]),
      transfer: named[i].transfer.map((s) => idx[s]),
      ...(named[i].pending ? { pending: true } : {}),
    }));
    stockCheckedAt = now;
    console.log(`Stores: ${stores.length}. Units: ${items.length} (${failed} checks failed; ${named.filter((n) => n.carried).length} kept their last known stores).`);
  } else {
    // prices: keep last store info, update prices, drop sold-out units, add new ones
    stores = prev.stores;
    stockCheckedAt = prev.stockCheckedAt || prev.updatedAt;
    items = [];
    for (const [id, u] of available) {
      const o = prevById.get(id);
      items.push({ ...u, ready: o ? o.ready : [], transfer: o ? o.transfer : [], ...(o && !o.pending ? {} : { pending: true }) });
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
    h.k = keyOf(it); // lets history follow the unit if the shop re-imports it with a new ID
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
    const h = history.variants[String(it.id)];
    const prices = h.points.map((p) => p[1]);
    it.key = keyOf(it);
    it.firstSeen = h.firstSeen;
    it.prevPrice = prices.length > 1 ? prices[prices.length - 2] : null;
    // When the current price took effect: the date of the newest history point, which
    // is only ever added on a change. Lets the site order units by most recent drop.
    it.changedAt = h.points.length ? String(h.points[h.points.length - 1][0]).slice(0, 10) : null;
    it.lowest = Math.min(...prices);
    it.highest = Math.max(...prices);
  }
  items.sort((a, b) => a.id - b.id);

  const sortedHistory = Object.fromEntries(Object.entries(history.variants).sort(([a], [b]) => a.localeCompare(b)));
  await safeWrite(files.history, linesJson({ updatedAt: now }, "variants", sortedHistory));
  await safeWrite(files.changes, linesJson({ updatedAt: now, trackingSince: changes.trackingSince || now }, "changes", changes.changes));
  await safeWrite(files.latest, linesJson(
    { updatedAt: now, stockCheckedAt, productCount: products.length, stores }, "items", items));
  // A clean run clears any pause (and its strike count) and any held-back change.
  await fs.rm(files.pause, { force: true });
  await fs.rm(files.pending, { force: true });
  console.log(`Saved ${items.length} units.`);
}

main().catch(async (e) => {
  console.error("\nRUN STOPPED: " + e.message);
  if (e instanceof Blocked) {
    // Back off: 3 h the first time, then 12 h, 24 h, 48 h if blocks keep coming.
    // A single stray "forbidden" therefore costs hours, not a day.
    const file = path.join(OUT, "paused.json");
    const before = await readJson(file, null).catch(() => null);
    const strikes = (before?.strikes || 0) + 1;
    const hours = PAUSE_STEPS_H[Math.min(strikes, PAUSE_STEPS_H.length) - 1];
    const until = new Date(Date.now() + hours * 3600e3).toISOString();
    await safeWrite(file, JSON.stringify({ since: new Date().toISOString(), until, strikes, reason: e.message }) + "\n").catch(() => {});
    console.error(`Block #${strikes}: pausing all requests for ${hours} h (until ${until}).`);
    process.exit(2);
  }
  process.exit(e instanceof Held ? 3 : 1);
});
