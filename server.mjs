// Carousell MY watcher service.
// Opens search pages (sorted by Recent) in a real Chrome so Cloudflare lets it through,
// extracts the listing cards, and remembers which listing IDs it has already reported.
//
//   GET /health
//   GET /search?q=Quiksilver            -> all listings on the first results page (~48)
//   GET /new?q=Quiksilver[&maxPrice=100][&minPrice=10][&strict=1]
//                                       -> only listings not seen before (first call per query seeds silently)
//   GET /ack?q=Quiksilver&ids=123,456   -> mark listings as alerted (n8n calls this after Discord accepted them;
//                                          until then /new keeps returning them)

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3939;
const HOST = process.env.HOST || '127.0.0.1';
// Cloudflare blocks headless Chrome, so the default is a real window moved off-screen.
// HEADLESS=1 -> try headless anyway; SHOW_WINDOW=1 -> keep the window on screen (to tick a challenge).
const HEADLESS = process.env.HEADLESS === '1';
const SHOW_WINDOW = process.env.SHOW_WINDOW === '1';
const PROFILE_DIR = path.join(DIR, 'chrome-profile');
const SEEN_FILE = path.join(DIR, 'data', 'seen.json');
const MAX_IDS_PER_QUERY = 3000;

// ---------- browser ----------
let ctxPromise = null;
function getContext() {
  if (!ctxPromise) {
    ctxPromise = chromium
      .launchPersistentContext(PROFILE_DIR, {
        channel: 'chrome',
        headless: HEADLESS,
        locale: 'en-MY',
        viewport: { width: 1366, height: 900 },
        args: [
          '--disable-blink-features=AutomationControlled',
          ...(!HEADLESS && !SHOW_WINDOW ? ['--window-position=-2400,0'] : []),
        ],
      })
      .then((ctx) => {
        ctx.on('close', () => { ctxPromise = null; });
        return ctx;
      })
      .catch((e) => { ctxPromise = null; throw e; });
  }
  return ctxPromise;
}

// Runs inside the page: turns listing cards into plain objects.
function extractListings() {
  const productPath = (a) => new URL(a.href, location.href).pathname;
  const uniqueProducts = (el) =>
    new Set([...el.querySelectorAll('a[href*="/p/"]')].map(productPath)).size;
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('a[href*="/p/"]')) {
    const p = productPath(a);
    const m = p.match(/-(\d+)\/?$/);
    if (!m || seen.has(m[1])) continue;
    seen.add(m[1]);
    // Climb to the largest ancestor that still holds only this one listing = the card.
    let card = a;
    while (card.parentElement && uniqueProducts(card.parentElement) === 1) card = card.parentElement;

    const lines = card.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
    const priceRe = /^RM\s?[\d,]+(\.\d+)?$/;
    const priceIdx = lines.findIndex((l) => priceRe.test(l));
    const img = [...card.querySelectorAll('img')].find((i) => /\/photos\/products\//.test(i.src));
    const sellerLink = [...card.querySelectorAll('a[href*="/u/"]')][0];
    const title = (img && img.alt && img.alt.trim()) || (priceIdx > 0 ? lines[priceIdx - 1] : '') || lines[0] || '';
    const price = priceIdx >= 0 ? lines[priceIdx] : null;
    const after = priceIdx >= 0 ? lines.slice(priceIdx + 1).filter((l) => !priceRe.test(l)) : [];
    out.push({
      id: m[1],
      title,
      price,
      priceNum: price ? Number(price.replace(/[^\d.]/g, '')) : null,
      condition: after[0] || null,
      seller: sellerLink ? productPath(sellerLink).split('/')[2] : null,
      timeAgo: lines.find((l) => /\bago$/i.test(l)) || null,
      url: location.origin + p,
      image: img ? img.src : null,
    });
  }
  return out;
}

const MAX_ATTEMPTS = Number(process.env.MAX_ATTEMPTS) || 3;
const isChallenge = (title) => /just a moment|attention required|security verification/i.test(title);

// One try: load the search page and wait for listing cards.
// Returns { items } or { blocked: true } (Cloudflare page) or throws for other failures.
async function scrapeOnce(page, url, waitMs) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  try {
    // Waits through the Cloudflare "Just a moment..." page if it clears by itself.
    await page.waitForSelector('a[href*="/p/"]', { timeout: waitMs });
  } catch {
    const title = await page.title().catch(() => '');
    if (isChallenge(title)) return { blocked: true };
    const err = new Error(`No listings found on the page (title: ${title})`);
    err.status = 404;
    throw err;
  }
  await page.waitForTimeout(1500); // let lazy images get their src
  return { items: await page.evaluate(extractListings) };
}

async function scrape(query) {
  const url = `https://www.carousell.com.my/search/${encodeURIComponent(query)}?sort_by=3`;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const ctx = await getContext();
    const page = await ctx.newPage();
    try {
      // Give later attempts longer to let the challenge resolve.
      const res = await scrapeOnce(page, url, 30_000 + (attempt - 1) * 15_000);
      if (res.items) {
        if (attempt > 1) console.log(`[${new Date().toISOString()}] q="${query}" passed Cloudflare on attempt ${attempt}`);
        return res.items;
      }
      console.warn(`[${new Date().toISOString()}] q="${query}" Cloudflare challenge on attempt ${attempt}/${MAX_ATTEMPTS}`);
    } catch (e) {
      // Network/timeouts: retry too; a real "no listings" page (404) is final.
      if (e.status === 404 || attempt === MAX_ATTEMPTS) throw e;
      console.warn(`[${new Date().toISOString()}] q="${query}" attempt ${attempt} failed: ${e.message}`);
    } finally {
      await page.close().catch(() => {});
    }
    if (attempt < MAX_ATTEMPTS) {
      // Warm up on the home page (lets Cloudflare set its cookie), then back off before retrying.
      const warm = await (await getContext()).newPage();
      try {
        await warm.goto('https://www.carousell.com.my/', { waitUntil: 'domcontentloaded', timeout: 60_000 });
        await warm.waitForTimeout(8_000 + Math.random() * 7_000);
      } catch { /* ignore */ } finally {
        await warm.close().catch(() => {});
      }
    }
  }
  const err = new Error(
    `Blocked by Cloudflare verification after ${MAX_ATTEMPTS} attempts. ` +
      'Restart the watcher with -ShowWindow and tick the checkbox in the Chrome window.',
  );
  err.status = 503;
  throw err;
}

// ---------- seen-state ----------
// Only a missing file means "start fresh". Any other read/parse error must stop the scan:
// treating it as empty would re-seed every brand silently and overwrite the history.
async function loadSeen() {
  let text;
  try { text = await fs.readFile(SEEN_FILE, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return {};
    const err = new Error(`Cannot read data/seen.json (${e.code || e.message}); not overwriting it.`);
    err.status = 500;
    throw err;
  }
  try { return JSON.parse(text); } catch (e) {
    const err = new Error(`data/seen.json is not valid JSON (${e.message}); fix or delete it.`);
    err.status = 500;
    throw err;
  }
}
async function saveSeen(state) {
  await fs.mkdir(path.dirname(SEEN_FILE), { recursive: true });
  const tmp = SEEN_FILE + '.tmp';
  await fs.writeFile(tmp, JSON.stringify(state, null, 1));
  await fs.rename(tmp, SEEN_FILE);
}

// seen.json is read-modify-written by /new and /ack: one writer at a time (no delay).
let stateLock = Promise.resolve();
const withState = (fn) => {
  const run = stateLock.then(fn, fn);
  stateLock = run.catch(() => {});
  return run;
};

// One scan at a time (shared browser).
// Between consecutive scans wait a random 3–8 s so brands aren't fetched back-to-back.
const MAX_QUEUED = Number(process.env.MAX_QUEUED) || 10;
const BLOCK_COOLDOWN_MS = 8 * 60_000;
let queue = Promise.resolve();
let queued = 0;
let lastScanEnd = 0;
let blockedUntil = 0;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const httpError = (status, message) => Object.assign(new Error(message), { status });
const serial = (fn) => {
  // Fail fast instead of piling up when runs overlap (e.g. while Cloudflare is blocking).
  if (queued >= MAX_QUEUED) return Promise.reject(httpError(503, `Watcher busy: ${queued} scans already queued.`));
  queued++;
  const job = async () => {
    try {
      if (Date.now() < blockedUntil) {
        throw httpError(503, `Skipped: Cloudflare blocked a scan recently; retrying after ${new Date(blockedUntil).toLocaleTimeString()}.`);
      }
      const gap = 3000 + Math.random() * 5000 - (Date.now() - lastScanEnd);
      if (gap > 0) await pause(gap);
      try { return await fn(); } finally { lastScanEnd = Date.now(); }
    } catch (e) {
      // After a full set of failed attempts, skip the remaining brands for a while
      // so one bad round does not take ~3 min per brand.
      if (e.status === 503 && /^Blocked by Cloudflare/.test(e.message)) blockedUntil = Date.now() + BLOCK_COOLDOWN_MS;
      throw e;
    } finally {
      queued--;
    }
  };
  const run = queue.then(job, job);
  queue = run.catch(() => {});
  return run;
};

function applyFilters(items, params, query) {
  const min = params.get('minPrice') ? Number(params.get('minPrice')) : null;
  const max = params.get('maxPrice') ? Number(params.get('maxPrice')) : null;
  const strict = params.get('strict') === '1';
  return items.filter((it) =>
    (min == null || (it.priceNum != null && it.priceNum >= min)) &&
    (max == null || (it.priceNum != null && it.priceNum <= max)) &&
    (!strict || it.title.toLowerCase().includes(query.toLowerCase())));
}

// Listing IDs already sent to Discord under ANY query (Quiksilver/Quicksilver, O'Neill/Oneill
// return many of the same listings), so one listing is alerted once.
const ALERTED_KEY = '__alerted__';
const MAX_ALERTED = 10000;
const remember = (list, ids, max) => [...new Set([...ids, ...(list || [])])].slice(0, max);

async function handleNew(query, params) {
  const items = await scrape(query);
  return withState(async () => {
    const state = await loadSeen();
    const key = query.toLowerCase();
    const entry = state[key];
    if (!entry) {
      state[key] = { ids: items.map((i) => i.id), seededAt: new Date().toISOString() };
      await saveSeen(state);
      return { query, seeded: true, scanned: items.length, newItems: [] };
    }
    const known = new Set(entry.ids);
    const alerted = new Set(state[ALERTED_KEY] || []);
    // Results are sorted newest first (bumped listings included). A real new listing is ABOVE the last
    // listing we already know. Unseen items below every known one are old listings that only came into view
    // because the page rendered a few more cards than last time (46 vs 48) or one above them was removed.
    // Using the LAST known index (not the first) keeps a known listing that was bumped to the top from
    // hiding a new one posted just before the bump.
    let lastKnown = -1;
    items.forEach((it, idx) => { if (known.has(it.id)) lastKnown = idx; });
    const candidates = [];
    const silent = []; // remembered now without an alert
    items.forEach((it, idx) => {
      if (known.has(it.id)) return;
      if (lastKnown !== -1 && idx > lastKnown) silent.push(it.id);         // old tail item
      else if (alerted.has(it.id)) silent.push(it.id);                      // already sent under another query
      else candidates.push(it);
    });
    const filtered = applyFilters(candidates, params, query);
    const filteredIds = new Set(filtered.map((i) => i.id));
    for (const it of candidates) if (!filteredIds.has(it.id)) silent.push(it.id); // outside price/strict filter
    if (silent.length) {
      entry.ids = remember(entry.ids, silent, MAX_IDS_PER_QUERY);
      console.log(`[${new Date().toISOString()}] q="${query}" remembered ${silent.length} item(s) without alerting (old tail / already alerted / filtered)`);
    }
    entry.lastScanAt = new Date().toISOString();
    await saveSeen(state);
    // New items are NOT remembered here: n8n calls /ack after Discord accepted the message.
    // If sending fails or n8n times out, they are returned again on the next scan.
    // Oldest first, so notifications arrive in posting order.
    const newItems = filtered.reverse();
    return { query, seeded: false, scanned: items.length, newCount: newItems.length, newItems };
  });
}

// Called by n8n after Discord accepted a message: remember these IDs for the query and globally.
async function handleAck(query, ids) {
  return withState(async () => {
    const state = await loadSeen();
    const key = query.toLowerCase();
    const entry = state[key] || (state[key] = { ids: [], seededAt: new Date().toISOString() });
    entry.ids = remember(entry.ids, ids, MAX_IDS_PER_QUERY);
    state[ALERTED_KEY] = remember(state[ALERTED_KEY], ids, MAX_ALERTED);
    await saveSeen(state);
    return { ok: true, query, acked: ids.length };
  });
}

// ---------- http ----------
const send = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = (u.searchParams.get('q') || '').trim();
    try {
      if (u.pathname === '/health') return send(res, 200, { ok: true });
      if (!q && (u.pathname === '/search' || u.pathname === '/new')) return send(res, 400, { error: 'missing ?q=' });
      if (u.pathname === '/search') {
        const items = await serial(() => scrape(q));
        return send(res, 200, { query: q, count: items.length, items: applyFilters(items, u.searchParams, q) });
      }
      if (u.pathname === '/new') {
        const started = Date.now();
        const out = await serial(() => handleNew(q, u.searchParams));
        console.log(`[${new Date().toISOString()}] /new q="${q}" scanned=${out.scanned} new=${out.newItems.length}${out.seeded ? ' (seeded)' : ''} ${Date.now() - started}ms`);
        return send(res, 200, out);
      }
      if (u.pathname === '/ack') {
        const ids = (u.searchParams.get('ids') || '').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
        if (!q || !ids.length) return send(res, 400, { error: 'need ?q=…&ids=1,2,3' });
        return send(res, 200, await handleAck(q, ids));
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      console.error(`[${new Date().toISOString()}] ${u.pathname} q="${q}" error: ${e.message}`);
      send(res, e.status || 500, { error: e.message });
    }
  })
  .listen(PORT, HOST, () => console.log(`carousell-watcher on http://${HOST}:${PORT} (headless=${HEADLESS}, window=${SHOW_WINDOW ? 'visible' : 'off-screen'})`));
