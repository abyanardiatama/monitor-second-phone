// Maujual stock & price monitor — scraper
// Reads the public Shopify catalogue of shop.maujual.com, checks per-store
// pickup availability for every in-stock variant, and keeps a price history.
// Node 18+ (uses global fetch). No dependencies.
//
// Output (in ./public/data):
//   latest.json   current snapshot: every in-stock variant + which stores have it
//   history.json  per-variant price history (a point only when the price changes)

import fs from "node:fs/promises";
import path from "node:path";

const BASE = "https://shop.maujual.com";
const OUT = path.resolve(process.argv[2] || "public/data");
const CONCURRENCY = Number(process.env.CONCURRENCY || 6);
const HISTORY_KEEP_DAYS = 60; // drop history of variants unseen for this long

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, type = "json") {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { "user-agent": "maujual-stock-monitor (personal use)" },
      });
      if (res.status === 429 || res.status >= 500) throw new Error("HTTP " + res.status);
      if (!res.ok) throw new Error("HTTP " + res.status);
      return type === "json" ? await res.json() : await res.text();
    } catch (e) {
      if (attempt === 4) throw new Error(`${url}: ${e.message}`);
      await sleep(1500 * (attempt + 1));
    }
  }
}

async function fetchCatalogue() {
  const products = [];
  for (let page = 1; page < 100; page++) {
    const { products: batch } = await get(`${BASE}/products.json?limit=250&page=${page}`);
    if (!batch.length) break;
    products.push(...batch);
  }
  return products;
}

const decode = (s) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
   .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
const strip = (s) => decode(s.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// Parses the Shopify "pickup-availability" section into {store: status}
// status: "ready" (Siap kamu pickup sekarang juga) | "transfer" (1–3 hari kerja) | "none"
function parseStores(html) {
  const out = {};
  const re = /<h3[^>]*>([\s\S]*?)<\/h3>\s*<p[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(html))) {
    const name = strip(m[1]);
    const note = strip(m[2]).toLowerCase();
    if (!name) continue;
    // "Siap kamu pickup sekarang juga" = in the store now.
    // "Bayar sekarang, pickup dalam 1–3 hari kerja" = has to be sent there first.
    out[name] = note.includes("siap") || note.includes("sekarang juga") ? "ready"
      : note.includes("hari kerja") || note.includes("ada stok") ? "transfer"
      : "none";
  }
  return out;
}

// Device type from the shop's own "Collection-…" tags; earbuds/headphones carry none.
const TAG_CATEGORY = {
  "Collection-Smartphone": "Phone",
  "Collection-Tablets": "Tablet",
  "Collection-Smartwatches": "Smartwatch",
  "Collection-Laptops": "Laptop",
};
function category(p) {
  for (const t of p.tags || []) if (TAG_CATEGORY[t]) return TAG_CATEGORY[t];
  const s = p.title.toLowerCase();
  if (/airpods|buds|earbud|openrun|openfit|opendots|quietcomfort|headphone|ultra open/.test(s)) return "Audio";
  if (/watch|band\b/.test(s)) return "Smartwatch";
  if (/\bpad\b|tab\b|ipad|matepad/.test(s)) return "Tablet";
  return "Other";
}

async function pool(items, n, fn) {
  const results = new Array(items.length);
  let i = 0, done = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { results[idx] = await fn(items[idx]); } catch (e) { results[idx] = { error: e.message }; }
      if (++done % 200 === 0) console.log(`  ${done}/${items.length}`);
    }
  }));
  return results;
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
}

async function main() {
  const now = new Date().toISOString();
  console.log("Fetching catalogue…");
  const products = await fetchCatalogue();
  const jobs = [];
  for (const p of products)
    for (const v of p.variants)
      if (v.available) jobs.push({ p, v });
  console.log(`${products.length} products, ${jobs.length} in-stock variants. Checking stores…`);

  const results = await pool(jobs, CONCURRENCY, async ({ p, v }) => {
    const html = await get(`${BASE}/variants/${v.id}/?section_id=pickup-availability`, "text");
    return parseStores(html);
  });

  const failed = results.filter((r) => r && r.error).length;
  if (failed > jobs.length * 0.1) throw new Error(`Too many failures (${failed}); not saving.`);

  const storeSet = new Set();
  const items = [];
  jobs.forEach(({ p, v }, i) => {
    const stores = results[i];
    if (!stores || stores.error) return;
    Object.keys(stores).forEach((s) => storeSet.add(s));
    items.push({
      id: v.id,
      product: p.title,
      handle: p.handle,
      brand: p.product_type || p.vendor || "",
      category: category(p),
      variant: v.title,
      price: Math.round(Number(v.price)),
      compareAt: v.compare_at_price ? Math.round(Number(v.compare_at_price)) : null,
      ready: Object.keys(stores).filter((s) => stores[s] === "ready"),
      transfer: Object.keys(stores).filter((s) => stores[s] === "transfer"),
    });
  });

  // ---- price history ----
  await fs.mkdir(OUT, { recursive: true });
  const historyFile = path.join(OUT, "history.json");
  const history = await readJson(historyFile, { variants: {} });
  const seen = new Set();
  for (const it of items) {
    const key = String(it.id);
    seen.add(key);
    const h = history.variants[key] || { firstSeen: now, points: [] };
    const last = h.points[h.points.length - 1];
    if (!last || last[1] !== it.price) h.points.push([now, it.price]);
    h.lastSeen = now;
    history.variants[key] = h;
  }
  const cutoff = Date.now() - HISTORY_KEEP_DAYS * 864e5;
  for (const [k, h] of Object.entries(history.variants))
    if (!seen.has(k) && new Date(h.lastSeen).getTime() < cutoff) delete history.variants[k];
  history.updatedAt = now;

  // enrich latest with history-derived fields so the page stays light
  for (const it of items) {
    const h = history.variants[String(it.id)];
    const prices = h.points.map((p) => p[1]);
    it.firstSeen = h.firstSeen;
    it.prevPrice = prices.length > 1 ? prices[prices.length - 2] : null;
    it.lowest = Math.min(...prices);
    it.highest = Math.max(...prices);
  }

  // store names → indices to keep the file small
  const stores = [...storeSet].sort();
  const idx = Object.fromEntries(stores.map((s, i) => [s, i]));
  for (const it of items) {
    it.ready = it.ready.map((s) => idx[s]);
    it.transfer = it.transfer.map((s) => idx[s]);
  }
  const latest = { updatedAt: now, productCount: products.length, stores, items };
  await fs.writeFile(path.join(OUT, "latest.json"), JSON.stringify(latest));
  await fs.writeFile(historyFile, JSON.stringify(history));
  console.log(`Saved ${items.length} variants across ${storeSet.size} stores (${failed} failed).`);
}

main().catch((e) => { console.error(e); process.exit(1); });
