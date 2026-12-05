"use strict";
{
const DEFAULT_STORE = "Maujual Mall Ambassador";
const ALL = "*all*";   // "every store" option in the picker
const isAll = () => state.store === ALL;
const PAGE = 60;
const STALE_HOURS = 12;   // warn when prices are older than this
const TZ = "Asia/Jakarta";
const $ = (id) => document.getElementById(id);

// Everything from the data files is treated as text, never as markup.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const okNum = (n) => typeof n === "number" && Number.isFinite(n);
const rp = (n) => (okNum(n) ? "Rp " + Math.round(n).toLocaleString("id-ID") : "–");
const fmtDate = (iso, opt) => { const d = new Date(iso); return isNaN(d) ? "–" : d.toLocaleString("id-ID", { timeZone: TZ, ...opt }); };

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

let DATA = null, HISTORY = null, shown = PAGE;
const state = {
  store: store.get("mm.store", null), avail: store.get("mm.avail", "ready") === "all" ? "all" : "ready",
  q: "", cat: "", brand: "", cond: "", sort: "price-asc", min: null, max: null,
  drop: false, fresh: false, watch: false,
};
// Watchlist keyed by product + variant, so it survives the shop re-importing units with new IDs.
let watch = new Set();

function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  if (!okNum(m)) return "at an unknown time";
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  return h < 48 ? h + " h ago" : Math.round(h / 24) + " days ago";
}
const NEW_DAYS = 14;
// "New" means newly listed by Maujual (their publish date) when we have it; otherwise
// new to this monitor. The first-run guard stops everything looking new on day one.
const isNew = (it) => {
  const t = Date.parse(it.listedAt);
  if (!isNaN(t)) return Date.now() - t < NEW_DAYS * 864e5;
  return it.firstSeen !== DATA.firstRun && Date.now() - new Date(it.firstSeen) < 48 * 3600e3;
};
const drop = (it) => (okNum(it.prevPrice) && it.prevPrice > it.price ? it.prevPrice - it.price : 0);

// Keep only records the page can show safely; a bad record is skipped, never fatal.
function clean(raw) {
  if (!raw || !Array.isArray(raw.items) || !Array.isArray(raw.stores)) throw new Error("bad shape");
  const stores = raw.stores.map(String);
  const ids = (a) => (Array.isArray(a) ? a.filter((i) => Number.isInteger(i) && i >= 0 && i < stores.length) : []);
  const items = raw.items.filter((it) => it && Number.isSafeInteger(it.id) && okNum(it.price) && it.price > 0)
    .map((it) => ({
      id: it.id, price: it.price, key: String(it.key || `${it.handle}|${it.variant}`),
      product: String(it.product ?? ""), variant: String(it.variant ?? ""), handle: String(it.handle ?? ""),
      brand: String(it.brand ?? ""), category: String(it.category || "Other"),
      ready: ids(it.ready), transfer: ids(it.transfer), pending: !!it.pending,
      prevPrice: okNum(it.prevPrice) ? it.prevPrice : null,
      lowest: okNum(it.lowest) ? it.lowest : it.price, highest: okNum(it.highest) ? it.highest : it.price,
      firstSeen: String(it.firstSeen || raw.updatedAt || ""), listedAt: String(it.listedAt || ""),
      changedAt: String(it.changedAt || ""),
    }));
  return { ...raw, stores, items, skipped: raw.items.length - items.length };
}

function atStore(it, si) {
  if (isAll()) {
    if (it.ready.length) return "ready";
    if (state.avail === "all" && it.transfer.length) return "transfer";
    return null;
  }
  if (it.ready.includes(si)) return "ready";
  if (state.avail === "all" && it.transfer.includes(si)) return "transfer";
  return null;
}
// How many stores have this unit (ready, or in transit when "all" is shown).
const storeCount = (it) => (it._here === "transfer" ? it.transfer.length : it.ready.length);

function filtered(si) {
  const q = state.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = DATA.items.filter((it) => {
    if (!(it._here = atStore(it, si))) return false;
    if (state.cat && it.category !== state.cat) return false;
    if (state.brand && it.brand !== state.brand) return false;
    if (state.cond && !it.variant.includes(state.cond)) return false;
    if (state.min != null && it.price < state.min) return false;
    if (state.max != null && it.price > state.max) return false;
    if (state.drop && !drop(it)) return false;
    if (state.fresh && !isNew(it)) return false;
    if (state.watch && !watch.has(it.key)) return false;
    if (q.length) {
      const hay = (it.product + " " + it.variant).toLowerCase();
      if (!q.every((w) => hay.includes(w))) return false;
    }
    return true;
  });
  const by = {
    "price-asc": (a, b) => a.price - b.price,
    "price-desc": (a, b) => b.price - a.price,
    drop: (a, b) => drop(b) - drop(a) || a.price - b.price,
    // Dropped units first, most recently dropped on top (pair with the ▼ filter).
    "drop-recent": (a, b) =>
      (drop(b) > 0) - (drop(a) > 0) ||
      String(b.changedAt).localeCompare(String(a.changedAt)) ||
      drop(b) - drop(a),
    new: (a, b) => String(b.listedAt || b.firstSeen).localeCompare(String(a.listedAt || a.firstSeen)) || a.price - b.price,
    stores: (a, b) => (b.ready.length + (state.avail === "all" ? b.transfer.length : 0)) - (a.ready.length + (state.avail === "all" ? a.transfer.length : 0)) || a.price - b.price,
    name: (a, b) => a.product.localeCompare(b.product) || a.price - b.price,
  }[state.sort] || ((a, b) => a.price - b.price);
  return rows.sort(by);
}

function itemHTML(it) {
  const b = [];
  if (drop(it)) b.push(`<span class="badge b-down">▼ ${rp(drop(it))}</span>`);
  if (okNum(it.prevPrice) && it.prevPrice < it.price) b.push(`<span class="badge b-up">▲ ${rp(it.price - it.prevPrice)}</span>`);
  if (it.highest > it.lowest && it.price === it.lowest) b.push(`<span class="badge b-low">Lowest seen</span>`);
  if (isNew(it)) b.push(`<span class="badge b-new">New</span>`);
  if (isAll()) { const n = storeCount(it); b.push(`<span class="badge b-store">${n} store${n > 1 ? "s" : ""}</span>`); }
  if (it._here === "transfer") b.push(`<span class="badge b-wait">1–3 days</span>`);
  const was = okNum(it.prevPrice) && it.prevPrice !== it.price ? `<small class="was">${rp(it.prevPrice)}</small>` : "";
  return `<div class="item" data-id="${it.id}">
    <div class="item-main">
      <div><div class="name">${esc(it.product)}</div><div class="variant">${esc(it.variant)}</div>
        ${b.length ? `<div class="badges">${b.join("")}</div>` : ""}</div>
      <div class="price">${rp(it.price)}${was}</div>
      <button type="button" class="star" aria-label="Watch ${esc(it.product)}" aria-pressed="${watch.has(it.key)}">★</button>
    </div>
    <div class="detail"></div>
  </div>`;
}

const CATS = [["", "All"], ["Phone", "Phones"], ["Tablet", "Tablets"], ["Smartwatch", "Watches"], ["Audio", "Audio"], ["Laptop", "Laptops"], ["Other", "Other"]];

function render() {
  const si = DATA.stores.indexOf(state.store);
  const here = DATA.items.filter((it) => atStore(it, si));
  const n = {}; here.forEach((it) => { n[it.category] = (n[it.category] || 0) + 1; });
  if (state.cat && !n[state.cat]) state.cat = "";
  $("cats").innerHTML = CATS.filter(([k]) => !k || n[k]).map(([k, label]) =>
    `<button type="button" class="chip" data-cat="${esc(k)}" aria-pressed="${state.cat === k}">${label}<span class="n">${k ? n[k] : here.length}</span></button>`).join("");
  const all = state.cat ? here.filter((it) => it.category === state.cat) : here;
  const rows = filtered(si);
  $("t-count").textContent = all.length;
  $("t-drop").textContent = all.filter(drop).length;
  $("t-new").textContent = all.filter(isNew).length;
  $("t-min").textContent = all.length ? rp(all.reduce((m, i) => Math.min(m, i.price), Infinity)) : "–";
  $("count").textContent = `${rows.length} of ${all.length} shown`;
  $("list").innerHTML = rows.length ? rows.slice(0, shown).map(itemHTML).join("")
    : `<div class="empty">Nothing matches these filters.</div>`;
  $("more").hidden = rows.length <= shown;
}

function sparkline(points) {
  const W = 400, H = 110, P = 8;
  const pts = points.filter((p) => Array.isArray(p) && okNum(p[1]) && !isNaN(new Date(p[0])));
  if (!pts.length) return "<p>No price history yet.</p>";
  const t = pts.map((p) => new Date(p[0]).getTime());
  const xs = [...t, Date.now()], ys = [...pts.map((p) => p[1]), pts[pts.length - 1][1]];
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const X = (v) => P + ((v - x0) / (x1 - x0 || 1)) * (W - 2 * P);
  const Y = (v) => (y1 === y0 ? H / 2 : P + (1 - (v - y0) / (y1 - y0)) * (H - 2 * P));
  let d = `M${X(xs[0])},${Y(ys[0])}`;
  for (let i = 1; i < xs.length; i++) d += ` H${X(xs[i])} V${Y(ys[i])}`; // price holds until it changes
  const dots = pts.map((p, i) => `<circle cx="${X(t[i])}" cy="${Y(p[1])}" r="3" class="dot"><title>${esc(fmtDate(p[0]))}: ${rp(p[1])}</title></circle>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Price history">
    <path d="${d}" class="line"/>${dots}</svg>`;
}

async function loadJson(file) {
  const r = await fetch(file, { cache: "no-cache" });
  if (!r.ok) throw new Error(file + ": HTTP " + r.status);
  return r.json();
}

async function openDetail(el) {
  const it = DATA.items.find((x) => String(x.id) === el.dataset.id);
  if (!it) return;
  const box = el.querySelector(".detail");
  el.classList.toggle("open");
  if (!el.classList.contains("open") || box.dataset.done) return;
  box.textContent = "Loading history…";
  if (!HISTORY) {
    try { HISTORY = await loadJson("data/history.json"); } catch { HISTORY = { variants: {} }; }
  }
  const h = HISTORY.variants?.[String(it.id)];
  const pts = h && Array.isArray(h.points) ? h.points : [[it.firstSeen, it.price]];
  const readyAt = it.ready.map((i) => DATA.stores[i]);
  const url = "https://shop.maujual.com/products/" + encodeURIComponent(it.handle) + "?variant=" + it.id;
  box.innerHTML = `
    <div class="chart"><h4>Price history</h4>${sparkline(pts)}
      <div class="meta">Low ${rp(it.lowest)} · High ${rp(it.highest)} · tracked since ${esc(fmtDate(it.firstSeen, { day: "numeric", month: "short" }))}${it.listedAt ? ` · listed ${esc(fmtDate(it.listedAt, { day: "numeric", month: "short", year: "numeric" }))}` : ""}${drop(it) && it.changedAt ? ` · dropped ${esc(fmtDate(it.changedAt, { day: "numeric", month: "short" }))}` : ""}</div></div>
    <div><h4>Ready now at</h4>
      <ul>${it.pending ? "<li>New unit: store info comes with the next stock scan</li>"
        : readyAt.length ? readyAt.map((s) => `<li>${esc(s.replace(/^Maujual (Store )?/, ""))}</li>`).join("") : "<li>No store right now</li>"}</ul>
      <a class="buy" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open on Maujual ↗</a></div>`;
  box.dataset.done = "1";
}

// ---- price-change calendar: are there more changes on payday (25th) or twin dates (12.12)?
async function renderReport() {
  const body = $("report-body");
  if (body.dataset.done) return;
  let log;
  try { log = await loadJson("data/changes.json"); } catch { body.textContent = "No price-change log yet."; return; }
  const rows = (Array.isArray(log.changes) ? log.changes : []).filter((c) => Array.isArray(c) && okNum(c[2]) && okNum(c[3]));
  const since = log.trackingSince || DATA.updatedAt;
  const dayKey = (iso) => new Date(iso).toLocaleDateString("en-CA", { timeZone: TZ }); // YYYY-MM-DD
  const byDay = {}, byHour = new Array(24).fill(0);
  let downs = 0;
  for (const c of rows) {
    const k = dayKey(c[0]);
    byDay[k] = byDay[k] || { n: 0, down: 0 };
    byDay[k].n++; if (c[3] < c[2]) { byDay[k].down++; downs++; }
    byHour[Number(new Date(c[0]).toLocaleString("en-GB", { timeZone: TZ, hour: "2-digit", hour12: false })) % 24]++;
  }
  const days = [];
  const start = new Date(Math.max(new Date(since).getTime(), Date.now() - 62 * 864e5));
  for (let d = new Date(start); d <= new Date(); d.setDate(d.getDate() + 1)) days.push(new Date(d));
  const cells = days.map((d) => {
    const k = dayKey(d), info = byDay[k];
    const [, m, dd] = k.split("-").map(Number);
    const key = dd === 25 || dd === m || (m === 12 && dd === 25);
    const label = `${dd}/${m}${info ? `: ${info.n} change${info.n > 1 ? "s" : ""}, ${info.down} down` : ": no changes"}`;
    return `<div class="day${info ? " has" : ""}${key ? " key" : ""}" title="${esc(label)}">${dd}<b>${info ? info.n : "·"}</b></div>`;
  }).join("");
  const maxH = Math.max(1, ...byHour);
  body.innerHTML = `
    <p>${rows.length ? `${rows.length} price changes (${downs} down) since ${esc(fmtDate(since, { day: "numeric", month: "long", year: "numeric" }))}.`
      : `No price changes recorded yet. Tracking since ${esc(fmtDate(since, { day: "numeric", month: "long", year: "numeric" }))}; checked every hour.`}</p>
    <div class="cal">${cells}</div>
    <p class="legend">Each box is a day (number = price changes). Dashed boxes are paydays (25th) and twin dates (e.g. 12/12).</p>
    ${rows.length ? `<h4>Time of day (WIB)</h4><svg class="hours" viewBox="0 0 240 70" preserveAspectRatio="none" role="img" aria-label="Price changes by hour">${
      byHour.map((n, h) => { const ht = Math.max(n ? 2 : 0.5, (n / maxH) * 70); return `<rect x="${h * 10 + 1}" y="${70 - ht}" width="8" height="${ht}"><title>${String(h).padStart(2, "0")}:00 · ${n}</title></rect>`; }).join("")}</svg>
      <div class="hours-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>` : ""}`;
  body.dataset.done = "1";
}

function bind() {
  const reset = () => { shown = PAGE; render(); };
  $("store").onchange = (e) => { state.store = e.target.value; store.set("mm.store", state.store); reset(); };
  document.querySelectorAll("[data-avail]").forEach((b) => b.onclick = () => {
    state.avail = b.dataset.avail; store.set("mm.avail", state.avail);
    document.querySelectorAll("[data-avail]").forEach((x) => x.setAttribute("aria-pressed", x === b));
    reset();
  });
  let t;
  $("q").oninput = (e) => { clearTimeout(t); t = setTimeout(() => { state.q = e.target.value.slice(0, 80); reset(); }, 150); };
  for (const k of ["brand", "cond", "sort"]) $(k).onchange = (e) => { state[k] = e.target.value; reset(); };
  for (const k of ["min", "max"]) $(k).oninput = (e) => {
    const v = Number(e.target.value); state[k] = e.target.value === "" || !okNum(v) ? null : v; reset();
  };
  for (const [id, k] of [["f-drop", "drop"], ["f-new", "fresh"], ["f-watch", "watch"]])
    $(id).onclick = (e) => { state[k] = !state[k]; e.currentTarget.setAttribute("aria-pressed", state[k]); reset(); };
  $("more").onclick = () => { shown += PAGE; render(); };
  $("cats").onclick = (e) => { const b = e.target.closest("[data-cat]"); if (b) { state.cat = b.dataset.cat; reset(); } };
  $("list").onclick = (e) => {
    const el = e.target.closest(".item"); if (!el) return;
    if (e.target.closest(".star")) {
      const it = DATA.items.find((x) => String(x.id) === el.dataset.id);
      if (!it) return;
      watch.has(it.key) ? watch.delete(it.key) : watch.add(it.key);
      store.set("mm.watch", [...watch]);
      e.target.setAttribute("aria-pressed", watch.has(it.key));
      return;
    }
    if (!e.target.closest("a")) openDetail(el);
  };
  $("report").addEventListener("toggle", (e) => { if (e.target.open) renderReport(); });
}

const STOP = new Set(["maujual", "store", "mall", "city", "the", "toko"]);
const words = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w));
function matchStore(name, stores) {
  if (!name) return null;
  if (stores.includes(name)) return name;
  const want = words(name);
  let best = null, score = 0;
  for (const s of stores) {
    // "ambasador" vs "ambassador": compare the first 5 letters of each word
    const have = words(s);
    const n = want.filter((w) => have.some((h) => h.slice(0, 5) === w.slice(0, 5))).length;
    if (n > score) { best = s; score = n; }
  }
  return best;
}

async function init() {
  try {
    DATA = clean(await loadJson("data/latest.json"));
  } catch (e) {
    $("updated").textContent = "Couldn't load the data right now. Try again in a few minutes.";
    return;
  }
  DATA.firstRun = DATA.items.reduce((m, i) => (i.firstSeen && i.firstSeen < m ? i.firstSeen : m), DATA.updatedAt || "");
  // Old watchlists stored unit IDs: convert them to product+variant keys once.
  const byId = new Map(DATA.items.map((i) => [i.id, i.key]));
  watch = new Set((store.get("mm.watch", []) || []).map((w) => (typeof w === "number" ? byId.get(w) : w)).filter((w) => typeof w === "string"));
  store.set("mm.watch", [...watch]);

  // If a store was renamed, find it by its distinctive words instead of silently
  // jumping to the first store in the list — and say so.
  const wanted = state.store || DEFAULT_STORE;
  if (wanted === ALL) {
    state.store = ALL;
  } else {
    const found = matchStore(wanted, DATA.stores);
    state.store = found || DATA.stores[0];
    if (state.store !== wanted && state.store) {
      $("notice").hidden = false;
      $("notice").textContent = found
        ? `"${wanted}" now appears as "${found}".`
        : `"${wanted}" isn't in Maujual's store list anymore, so this shows "${state.store}". Pick your store above.`;
    }
  }
  store.set("mm.store", state.store);
  $("store").innerHTML = `<option value="${ALL}"${state.store === ALL ? " selected" : ""}>All stores</option>`
    + DATA.stores.map((s) => `<option${s === state.store ? " selected" : ""}>${esc(s)}</option>`).join("");
  const brands = [...new Set(DATA.items.map((i) => i.brand).filter(Boolean))].sort();
  $("brand").innerHTML += brands.map((b) => `<option>${esc(b)}</option>`).join("");
  document.querySelectorAll("[data-avail]").forEach((x) => x.setAttribute("aria-pressed", x.dataset.avail === state.avail));
  const stock = DATA.stockCheckedAt || DATA.updatedAt;
  $("updated").textContent = `Prices updated ${ago(DATA.updatedAt)} · store stock checked ${ago(stock)} · ${DATA.items.length.toLocaleString("id-ID")} in-stock units`;
  const ageH = (Date.now() - new Date(DATA.updatedAt)) / 3600e3;
  if (!(ageH < STALE_HOURS)) {
    $("stale").hidden = false;
    $("stale").textContent = `Data may be out of date: last updated ${fmtDate(DATA.updatedAt, { dateStyle: "medium", timeStyle: "short" })} WIB. The automatic check may be paused or failing.`;
  }
  bind();
  render();
}
init();
}
