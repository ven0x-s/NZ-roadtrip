#!/usr/bin/env node
/*
 * NZ-roadtrip server: serveert de website en bewaart notes.json en route.json in DATA_DIR.
 * Geen dependencies, alleen Node.js (>= 20) standaardmodules.
 *
 * Omgevingsvariabelen (zie HANDOVER.md):
 *   PORT=8080  HOST=0.0.0.0  DATA_DIR=./data-store  SEED_DIR=./data  BACKUP_KEEP=30
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const APP_DIR = __dirname;
const PORT = intEnv('PORT', 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(APP_DIR, process.env.DATA_DIR || 'data-store');
const SEED_DIR = path.resolve(APP_DIR, process.env.SEED_DIR || 'data');
/* Bewerk-link (Tailscale) voor de Admin-knop op de publieke, alleen-lezen site. Alleen https. */
const ADMIN_URL = /^https:\/\/[^\s"<>]+$/.test(process.env.ADMIN_URL || '') ? process.env.ADMIN_URL : '';
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = intEnv('BACKUP_KEEP', 30);
const MAX_BODY = 2 * 1024 * 1024;
const STARTED = Date.now();
const VERSION = readVersion();

const DOCS = { notes: validateNotes, route: validateRoute, suggestions: validateSuggestions, places: validatePlaces };

function intEnv(name, def) {
  const v = parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v >= 0 ? v : def;
}
function readVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version || '0'; } catch { return '0'; }
}
function log(...a) { console.log(new Date().toISOString(), ...a); }

/* ---------- opslag ---------- */

const etagOf = (buf) => '"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '"';
const docPath = (name) => path.join(DATA_DIR, name + '.json');

/* Eén schrijfactie tegelijk per document, zodat controle en schrijven samen atomair zijn. */
const locks = new Map();
function withLock(name, fn) {
  const prev = locks.get(name) || Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(name, next.catch(() => {}));
  return next;
}

async function readDoc(name) {
  const buf = await fsp.readFile(docPath(name));
  return { buf, etag: etagOf(buf) };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Schrijft eerst naar een tijdelijk bestand en hernoemt dat daarna; een crash laat nooit een half bestand achter. */
async function atomicWrite(file, buf) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const fh = await fsp.open(tmp, 'w');
  try {
    await fh.writeFile(buf);
    await fh.sync();
  } finally {
    await fh.close();
  }
  for (let i = 0; ; i++) {
    try { await fsp.rename(tmp, file); break; } catch (err) {
      // Windows/OneDrive of een virusscanner kan het doelbestand even vasthouden.
      if (i < 6 && ['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) { await sleep(40 * (i + 1)); continue; }
      await fsp.rm(tmp, { force: true });
      throw err;
    }
  }
  // Map zelf ook flushen zodat de rename een stroomstoring overleeft (kan niet op Windows).
  if (process.platform !== 'win32') {
    let d;
    try { d = await fsp.open(path.dirname(file), 'r'); await d.sync(); } catch { /* niet elk bestandssysteem */ } finally { await d?.close().catch(() => {}); }
  }
}

let backupSeq = 0;
async function backup(name) {
  const src = docPath(name);
  if (!fs.existsSync(src)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(BACKUP_DIR, `${name}-${stamp}-${String(backupSeq++ % 1000).padStart(3, '0')}.json`);
  await fsp.copyFile(src, dest);
  const all = (await fsp.readdir(BACKUP_DIR)).filter((f) => f.startsWith(name + '-') && f.endsWith('.json')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - BACKUP_KEEP))) {
    await fsp.rm(path.join(BACKUP_DIR, old), { force: true });
  }
}

async function seed() {
  await fsp.mkdir(BACKUP_DIR, { recursive: true });
  for (const name of Object.keys(DOCS)) {
    const dest = docPath(name);
    if (fs.existsSync(dest)) continue;
    const src = path.join(SEED_DIR, name + '.json');
    let buf;
    try { buf = await fsp.readFile(src); JSON.parse(buf.toString('utf8')); } catch (err) {
      if (name !== 'route') buf = Buffer.from('{}\n');
      else throw new Error(`Kan ${src} niet lezen om DATA_DIR te vullen: ${err.message}`);
    }
    await atomicWrite(dest, buf);
    log(`seed: ${name}.json gekopieerd uit ${src}`);
  }
}

/* ---------- migratie dagplanning ---------- */

/* Dagplanningen (notes._days) en reels (links[].day) hingen aan een datum. Bij het verschuiven van de
   route zouden ze dan loskomen. Nu hangen ze aan "<stopId>@<dagnummer binnen de stop>". Deze functie
   zet oude datumsleutels om met de route van dat moment. Geeft het aantal omgezette sleutels terug. */
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function dayKeyFor(route, date) {
  const stops = route.stops || [];
  const diff = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 864e5);
  for (const st of stops) if (st.from <= date && date < st.to) return `${st.id}@${diff(st.from, date)}`;
  const last = stops[stops.length - 1];
  if (last && date === last.to) return `${last.id}@${diff(last.from, date)}`;
  return null;
}
function migrateDayKeys(notes, route) {
  let n = 0;
  if (!isObj(notes)) return 0;
  if (isObj(notes._days)) {
    for (const k of Object.keys(notes._days)) {
      if (!DATE_RE.test(k)) continue;
      const nk = dayKeyFor(route, k);
      if (!nk) continue; // valt buiten de route: laten staan, niets weggooien
      const old = notes._days[k];
      const cur = notes._days[nk];
      if (isObj(cur) && isObj(old)) {
        const ids = new Set((cur.items || []).map((x) => x.id));
        cur.items = [...(cur.items || []), ...(old.items || []).filter((x) => !ids.has(x.id))];
        if (old.note && old.note !== cur.note) cur.note = cur.note ? cur.note + '\n\n' + old.note : old.note;
      } else notes._days[nk] = old;
      delete notes._days[k];
      n++;
    }
  }
  for (const [k, e] of Object.entries(notes)) {
    if (k === '_days' || !isObj(e) || !Array.isArray(e.links)) continue;
    for (const l of e.links) {
      if (isObj(l) && typeof l.day === 'string' && DATE_RE.test(l.day)) {
        const nk = dayKeyFor(route, l.day);
        if (nk) { l.day = nk; n++; }
      }
    }
  }
  return n;
}

async function migrateOnStart() {
  const notes = JSON.parse((await readDoc('notes')).buf.toString('utf8'));
  const route = JSON.parse((await readDoc('route')).buf.toString('utf8'));
  const n = migrateDayKeys(notes, route);
  if (!n) return;
  await backup('notes');
  await atomicWrite(docPath('notes'), Buffer.from(JSON.stringify(notes, null, 1) + '\n'));
  log(`migratie: ${n} dagplanning/reel sleutel(s) van datum naar stop@dag omgezet (backup gemaakt)`);
}

/* ---------- validatie ---------- */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

function validateNotes(doc) {
  if (!isObj(doc)) return 'notes moet een JSON object zijn';
  for (const [k, v] of Object.entries(doc)) {
    if (!isObj(v)) return `notes["${k}"] moet een object zijn`;
    if (k === '_days') continue;
    if (v.links !== undefined && !Array.isArray(v.links)) return `notes["${k}"].links moet een lijst zijn`;
    if (v.campings !== undefined && !Array.isArray(v.campings)) return `notes["${k}"].campings moet een lijst zijn`;
  }
  return null;
}

/* ---------- suggesties (ideeën van het web, per stop) ---------- */

const SUGG_TYPES = ['activity', 'food', 'viewpoint', 'walk', 'tip', 'camp'];
const SUGG_STATUS = ['nieuw', 'bewaard', 'verborgen'];
const LINK_KINDS = ['blog', 'reddit', 'instagram', 'tiktok', 'youtube', 'official', 'other'];

function suggItemProblem(it, where) {
  if (!isObj(it)) return `${where}: item moet een object zijn`;
  if (typeof it.id !== 'string' || !it.id || it.id.length > 120) return `${where}: id (tekst) ontbreekt`;
  if (!SUGG_TYPES.includes(it.type)) return `${where} ${it.id}: type moet een van ${SUGG_TYPES.join('|')} zijn`;
  if (typeof it.title !== 'string' || !it.title.trim()) return `${where} ${it.id}: title ontbreekt`;
  if (it.description !== undefined && typeof it.description !== 'string') return `${where} ${it.id}: description moet tekst zijn`;
  if (it.why !== undefined && it.why !== null && typeof it.why !== 'string') return `${where} ${it.id}: why moet tekst zijn`;
  if (it.status !== undefined && !SUGG_STATUS.includes(it.status)) return `${where} ${it.id}: status moet ${SUGG_STATUS.join('|')} zijn`;
  if (it.tags !== undefined && (!Array.isArray(it.tags) || it.tags.some((t) => typeof t !== 'string'))) return `${where} ${it.id}: tags moet een lijst met tekst zijn`;
  if (it.source_count !== undefined && it.source_count !== null && !Number.isFinite(it.source_count)) return `${where} ${it.id}: source_count moet een getal zijn`;
  if (it.links !== undefined) {
    if (!Array.isArray(it.links)) return `${where} ${it.id}: links moet een lijst zijn`;
    for (const l of it.links) {
      if (!isObj(l) || typeof l.url !== 'string' || !/^https?:\/\//i.test(l.url)) return `${where} ${it.id}: elke link heeft een http(s) url nodig`;
      if (l.kind !== undefined && !LINK_KINDS.includes(l.kind)) return `${where} ${it.id}: link kind moet ${LINK_KINDS.join('|')} zijn`;
    }
  }
  return null;
}

/* Vorm: { "<stopId>": [ item, … ] } */
function validateSuggestions(doc) {
  if (!isObj(doc)) return 'suggestions moet een JSON object zijn';
  for (const [stop, items] of Object.entries(doc)) {
    if (!Array.isArray(items)) return `suggestions["${stop}"] moet een lijst zijn`;
    const ids = new Set();
    for (const it of items) {
      const p = suggItemProblem(it, stop);
      if (p) return p;
      if (ids.has(it.id)) return `${stop}: dubbele id ${it.id}`;
      ids.add(it.id);
    }
  }
  return null;
}

/* Voegt geïmporteerde ideeën samen: per stop en item id. Inhoud wordt bijgewerkt, maar de status
   die de gebruiker koos (bewaard / verborgen) en items die niet in de import staan blijven staan. */
async function apiSuggestionsImport(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
  const incoming = isObj(body) && isObj(body.stops) ? body.stops : body;
  if (!isObj(incoming)) return sendJson(res, 422, { error: 'invalid_document', message: 'verwacht { "<stopId>": [items] } of { "stops": { … } }' });
  for (const [stop, items] of Object.entries(incoming)) {
    if (!Array.isArray(items)) return sendJson(res, 422, { error: 'invalid_document', message: `${stop} moet een lijst zijn` });
    for (const it of items) {
      const p = suggItemProblem(it, stop);
      if (p) return sendJson(res, 422, { error: 'invalid_document', message: p });
    }
  }
  const route = JSON.parse((await readDoc('route')).buf.toString('utf8'));
  const stopIds = new Set(route.stops.map((x) => x.id));

  return withLock('suggestions', async () => {
    const cur = await readDoc('suggestions');
    const doc = JSON.parse(cur.buf.toString('utf8'));
    const stats = { added: 0, updated: 0, unchanged: 0, skippedStops: [] };
    for (const [stop, items] of Object.entries(incoming)) {
      if (!stopIds.has(stop)) { stats.skippedStops.push(stop); continue; }
      const list = Array.isArray(doc[stop]) ? doc[stop] : (doc[stop] = []);
      for (const it of items) {
        const clean = { ...it, links: (it.links || []).map((l) => ({ url: l.url, kind: l.kind || 'other', title: l.title || '' })), tags: it.tags || [] };
        const i = list.findIndex((x) => x.id === it.id);
        if (i < 0) { list.push({ ...clean, status: it.status || 'nieuw' }); stats.added++; continue; }
        const merged = { ...list[i], ...clean, status: list[i].status || it.status || 'nieuw' };
        if (JSON.stringify(merged) === JSON.stringify(list[i])) stats.unchanged++;
        else { list[i] = merged; stats.updated++; }
      }
    }
    const out = Buffer.from(JSON.stringify(doc, null, 1) + '\n');
    const etag = etagOf(out);
    if (etag !== cur.etag) {
      await backup('suggestions');
      await atomicWrite(docPath('suggestions'), out);
      log(`import suggestions: +${stats.added} ~${stats.updated} =${stats.unchanged}${stats.skippedStops.length ? ' overgeslagen: ' + stats.skippedStops.join(',') : ''}`);
    }
    return sendJson(res, 200, { ok: true, etag, ...stats }, { ETag: etag });
  });
}

/* ---------- achtergrondinformatie per plek (places.json) ---------- */

const CAP_SHORT = 300;   // tagline, labels, waarden, bijschriften
const CAP_LONG = 6000;   // intro, history
const CAP_LIST = 40;     // max items per lijst
const PLACE_STRINGS = { tagline: CAP_SHORT, maori_name: CAP_SHORT, maori_meaning: 1000, intro: CAP_LONG, history: CAP_LONG };
const isHttps = (u) => typeof u === 'string' && u.length <= 2000 && /^https:\/\/[^\s]+$/i.test(u);

function strProblem(v, cap, where) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return `${where} moet tekst zijn`;
  if (v.length > cap) return `${where} is te lang (max ${cap} tekens)`;
  return null;
}
function listProblem(v, where, check) {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v)) return `${where} moet een lijst zijn`;
  if (v.length > CAP_LIST) return `${where} heeft te veel items (max ${CAP_LIST})`;
  for (let i = 0; i < v.length; i++) { const p = check(v[i], `${where}[${i}]`); if (p) return p; }
  return null;
}
const labelValue = (x, w) => (!isObj(x) ? `${w} moet {label,value} zijn` : strProblem(x.label, CAP_SHORT, w + '.label') || strProblem(x.value, 1000, w + '.value'));

function placeProblem(p, stop) {
  const w = `places["${stop}"]`;
  if (!isObj(p)) return `${w} moet een object zijn`;
  for (const [k, cap] of Object.entries(PLACE_STRINGS)) { const e = strProblem(p[k], cap, `${w}.${k}`); if (e) return e; }
  if (p.weather_march !== undefined && p.weather_march !== null) {
    if (!isObj(p.weather_march)) return `${w}.weather_march moet een object zijn`;
    for (const k of ['day', 'night', 'rain', 'sunset']) { const e = strProblem(p.weather_march[k], CAP_SHORT, `${w}.weather_march.${k}`); if (e) return e; }
    const e = strProblem(p.weather_march.note, 1000, `${w}.weather_march.note`); if (e) return e;
  }
  return listProblem(p.facts, w + '.facts', labelValue)
    || listProblem(p.practical, w + '.practical', labelValue)
    || listProblem(p.local_tips, w + '.local_tips', (x, ww) => strProblem(x ?? 0, 1000, ww))
    || listProblem(p.food, w + '.food', (x, ww) => strProblem(x ?? 0, 1000, ww))
    || listProblem(p.photos, w + '.photos', (x, ww) => {
      if (!isObj(x)) return `${ww} moet een object zijn`;
      if (!isHttps(x.url)) return `${ww}.url moet een https link zijn`;
      if (x.page !== undefined && x.page !== null && x.page !== '' && !isHttps(x.page)) return `${ww}.page moet een https link zijn`;
      return strProblem(x.credit, CAP_SHORT, ww + '.credit') || strProblem(x.license, CAP_SHORT, ww + '.license') || strProblem(x.caption, CAP_SHORT, ww + '.caption');
    })
    || listProblem(p.sources, w + '.sources', (x, ww) => {
      if (!isObj(x)) return `${ww} moet een object zijn`;
      if (!isHttps(x.url)) return `${ww}.url moet een https link zijn`;
      return strProblem(x.title, CAP_SHORT, ww + '.title');
    });
}

/* Vorm: { "<stopId>": { tagline, maori_name, …, photos:[…], sources:[…] } } */
function validatePlaces(doc) {
  if (!isObj(doc)) return 'places moet een JSON object zijn';
  for (const [stop, p] of Object.entries(doc)) { const e = placeProblem(p, stop); if (e) return e; }
  return null;
}

/* Import: per stop wordt het hele object vervangen; onbekende stops worden overgeslagen. */
async function apiPlacesImport(req, res) {
  const raw = await readBody(req);
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return sendJson(res, 400, { error: 'invalid_json' }); }
  const incoming = isObj(body) && isObj(body.stops) ? body.stops : body;
  if (!isObj(incoming)) return sendJson(res, 422, { error: 'invalid_document', message: 'verwacht { "<stopId>": {…} } of { "stops": { … } }' });
  const problem = validatePlaces(incoming);
  if (problem) return sendJson(res, 422, { error: 'invalid_document', message: problem });
  const route = JSON.parse((await readDoc('route')).buf.toString('utf8'));
  const stopIds = new Set(route.stops.map((x) => x.id));

  return withLock('places', async () => {
    const cur = await readDoc('places');
    const doc = JSON.parse(cur.buf.toString('utf8'));
    const stats = { replaced: 0, added: 0, unchanged: 0, skippedStops: [] };
    for (const [stop, p] of Object.entries(incoming)) {
      if (!stopIds.has(stop)) { stats.skippedStops.push(stop); continue; }
      if (!(stop in doc)) stats.added++;
      else if (JSON.stringify(doc[stop]) === JSON.stringify(p)) { stats.unchanged++; continue; }
      else stats.replaced++;
      doc[stop] = p;
    }
    const out = Buffer.from(JSON.stringify(doc, null, 1) + '\n');
    const etag = etagOf(out);
    if (etag !== cur.etag) {
      await backup('places');
      await atomicWrite(docPath('places'), out);
      log(`import places: +${stats.added} ~${stats.replaced} =${stats.unchanged}${stats.skippedStops.length ? ' overgeslagen: ' + stats.skippedStops.join(',') : ''}`);
    }
    return sendJson(res, 200, { ok: true, etag, ...stats }, { ETag: etag });
  });
}

const NZ_BOUNDS = { latMin: -48, latMax: -34, lngMin: 165, lngMax: 179 };
const inNZ = (lat, lng) => typeof lat === 'number' && typeof lng === 'number'
  && lat >= NZ_BOUNDS.latMin && lat <= NZ_BOUNDS.latMax && lng >= NZ_BOUNDS.lngMin && lng <= NZ_BOUNDS.lngMax;
const addDaysIso = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/* Route: unieke ids (ook van verwijderde stops, zodat een nieuwe stop nooit oude notities erft),
   aaneengesloten data (to = from + nights = from van de volgende stop) en coördinaten binnen NZ. */
function validateRoute(doc) {
  if (!isObj(doc) || !Array.isArray(doc.stops) || !doc.stops.length) return 'route moet een object met een niet-lege lijst stops zijn';
  if (doc.deleted !== undefined && !Array.isArray(doc.deleted)) return 'deleted moet een lijst zijn';
  const ids = new Set();
  const actIds = new Set();
  const islands = isObj(doc.islands) ? Object.keys(doc.islands) : ['zuid', 'noord'];
  for (const s of [...doc.stops, ...(doc.deleted || [])]) {
    if (!isObj(s) || typeof s.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,60}$/.test(s.id)) return `elke stop heeft een id nodig (kleine letters, cijfers en -): ${isObj(s) ? s.id : s}`;
    if (ids.has(s.id)) return `dubbele stop id: ${s.id}`;
    ids.add(s.id);
  }
  for (let i = 0; i < doc.stops.length; i++) {
    const s = doc.stops[i];
    if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 120) return `stop ${s.id}: naam ontbreekt of is te lang`;
    if (!islands.includes(s.island)) return `stop ${s.id}: eiland moet ${islands.join(' of ')} zijn`;
    if (!isDate(s.from) || !isDate(s.to)) return `stop ${s.id}: from en to moeten JJJJ-MM-DD zijn`;
    if (!Number.isInteger(s.nights) || s.nights < 1 || s.nights > 60) return `stop ${s.id}: nights moet een heel getal van 1 tot 60 zijn`;
    if (addDaysIso(s.from, s.nights) !== s.to) return `stop ${s.id}: to (${s.to}) klopt niet met from + ${s.nights} nachten`;
    if (i > 0 && doc.stops[i - 1].to !== s.from) return `stop ${s.id}: begint op ${s.from}, maar de vorige stop eindigt op ${doc.stops[i - 1].to}`;
    if (!inNZ(s.lat, s.lng)) return `stop ${s.id}: coördinaten liggen niet in Nieuw-Zeeland`;
    for (const k of ['arrive', 'sleep']) if (s[k] !== undefined && s[k] !== null && (typeof s[k] !== 'string' || s[k].length > 300)) return `stop ${s.id}: ${k} moet tekst zijn (max 300)`;
    if (s.activities !== undefined && !Array.isArray(s.activities)) return `stop ${s.id}: activities moet een lijst zijn`;
    for (const a of s.activities || []) {
      if (!isObj(a) || typeof a.id !== 'string' || !a.id) return `stop ${s.id}: elke activiteit heeft een id nodig`;
      if (actIds.has(a.id)) return `dubbele activiteit id: ${a.id}`;
      actIds.add(a.id);
      if (typeof a.name !== 'string' || !a.name.trim()) return `activiteit ${a.id}: naam ontbreekt`;
      if (!inNZ(a.lat, a.lng)) return `activiteit ${a.id}: coördinaten liggen niet in Nieuw-Zeeland`;
    }
  }
  if (doc.ferry !== undefined && doc.ferry !== null) {
    if (!isObj(doc.ferry) || !isDate(doc.ferry.date)) return 'ferry.date moet JJJJ-MM-DD zijn';
  }
  return null;
}

/* Zet de route terug naar de versie van vóór de laatste opslag (nieuwste backup). Dat maakt zelf ook
   een backup, dus nog een keer drukken zet de wijziging weer terug. If-Match is verplicht, zodat je
   niet per ongeluk de opslag van iemand anders ongedaan maakt. */
async function apiRouteUndo(req, res) {
  const ifMatch = req.headers['if-match'];
  if (!ifMatch) return sendJson(res, 428, { error: 'if_match_required' });
  return withLock('route', async () => {
    const cur = await readDoc('route');
    if (ifMatch !== '*' && ifMatch !== cur.etag) return sendJson(res, 412, { error: 'conflict', etag: cur.etag, data: JSON.parse(cur.buf.toString('utf8')) }, { ETag: cur.etag });
    const files = (await fsp.readdir(BACKUP_DIR)).filter((f) => f.startsWith('route-') && f.endsWith('.json')).sort();
    for (let i = files.length - 1; i >= 0; i--) {
      const buf = await fsp.readFile(path.join(BACKUP_DIR, files[i]));
      if (etagOf(buf) === cur.etag) continue; // identiek aan de huidige versie
      let doc;
      try { doc = JSON.parse(buf.toString('utf8')); } catch { continue; }
      if (validateRoute(doc)) continue;
      await backup('route');
      const out = Buffer.from(JSON.stringify(doc, null, 1) + '\n');
      await atomicWrite(docPath('route'), out);
      const etag = etagOf(out);
      log(`route ongedaan gemaakt: terug naar ${files[i]}`);
      return sendJson(res, 200, { ok: true, etag, restoredFrom: files[i], data: doc }, { ETag: etag });
    }
    return sendJson(res, 404, { error: 'no_backup', message: 'Er is geen eerdere versie van de route om naar terug te gaan.' });
  });
}

/* ---------- HTTP helpers ---------- */

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
};

function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = { ...SEC_HEADERS, 'Content-Length': buf.length, ...headers };
  if (!h['Content-Type']) h['Content-Type'] = 'application/json; charset=utf-8';
  res.writeHead(status, h);
  res.end(res.req.method === 'HEAD' ? undefined : buf);
}
const sendJson = (res, status, obj, headers = {}) => send(res, status, JSON.stringify(obj), { 'Cache-Control': 'no-store', ...headers });

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('te groot'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/* ---------- API ---------- */

async function apiDoc(req, res, name) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const { buf, etag } = await readDoc(name);
    if (req.headers['if-none-match'] === etag) return send(res, 304, '', { ETag: etag, 'Cache-Control': 'no-cache' });
    return send(res, 200, buf, { ETag: etag, 'Cache-Control': 'no-cache' });
  }
  if (req.method !== 'PUT') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET, HEAD, PUT' });

  const ifMatch = req.headers['if-match'];
  if (!ifMatch) return sendJson(res, 428, { error: 'if_match_required', message: 'Stuur de ETag van de versie die je hebt bewerkt mee in If-Match.' });

  const raw = await readBody(req);
  let doc;
  try { doc = JSON.parse(raw.toString('utf8')); } catch {
    return sendJson(res, 400, { error: 'invalid_json' });
  }
  if (name === 'notes') {
    try { migrateDayKeys(doc, JSON.parse((await readDoc('route')).buf.toString('utf8'))); } catch { /* route onleesbaar: niet migreren */ }
  }
  const problem = DOCS[name](doc);
  if (problem) return sendJson(res, 422, { error: 'invalid_document', message: problem });

  return withLock(name, async () => {
    const cur = await readDoc(name);
    if (ifMatch !== '*' && ifMatch !== cur.etag) {
      // Iemand anders heeft intussen opgeslagen: geef de nieuwste versie terug zodat de app kan samenvoegen.
      return sendJson(res, 412, { error: 'conflict', etag: cur.etag, data: JSON.parse(cur.buf.toString('utf8')) }, { ETag: cur.etag });
    }
    const out = Buffer.from(JSON.stringify(doc, null, 1) + '\n');
    const etag = etagOf(out);
    if (etag === cur.etag) return sendJson(res, 200, { ok: true, etag, unchanged: true }, { ETag: etag });
    await backup(name);
    await atomicWrite(docPath(name), out);
    log(`opgeslagen: ${name}.json (${out.length} bytes) ${cur.etag} -> ${etag}`);
    return sendJson(res, 200, { ok: true, etag }, { ETag: etag });
  });
}

async function apiHealth(req, res) {
  const docs = {};
  let ok = true;
  for (const name of Object.keys(DOCS)) {
    try {
      const { buf, etag } = await readDoc(name);
      JSON.parse(buf.toString('utf8'));
      docs[name] = { etag, bytes: buf.length };
    } catch (err) { ok = false; docs[name] = { error: err.code || err.message }; }
  }
  let writable = true;
  try { await fsp.access(DATA_DIR, fs.constants.W_OK); } catch { writable = false; ok = false; }
  let backups = 0;
  try { backups = (await fsp.readdir(BACKUP_DIR)).length; } catch { /* leeg */ }
  sendJson(res, ok ? 200 : 503, {
    status: ok ? 'ok' : 'error', version: VERSION, node: process.version,
    uptimeSeconds: Math.round((Date.now() - STARTED) / 1000), dataDir: DATA_DIR, writable, backups, docs,
  });
}

/* Instagram "share" links (instagram.com/share/reel/…) zijn doorverwijzingen; volg ze om de echte reel te vinden. */
const RESOLVE_HOSTS = /^(?:[\w-]+\.)?(?:instagram\.com|instagr\.am)$/i;
async function apiResolve(req, res, url) {
  let target;
  try { target = new URL(url.searchParams.get('url') || ''); } catch { return sendJson(res, 400, { error: 'invalid_url' }); }
  if (!/^https?:$/.test(target.protocol) || !RESOLVE_HOSTS.test(target.hostname)) return sendJson(res, 400, { error: 'host_not_allowed' });
  let cur = target.href;
  try {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(cur, {
        method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(6000),
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; roadtrip-planner)', Accept: 'text/html' },
      });
      const loc = r.headers.get('location');
      try { await r.body?.cancel(); } catch { /* negeer */ }
      if (r.status >= 300 && r.status < 400 && loc) {
        const next = new URL(loc, cur);
        if (!RESOLVE_HOSTS.test(next.hostname)) break;
        cur = next.href;
        if (/\/(?:reel|reels|p|tv)\/[\w-]+/.test(next.pathname) && !/\/share\//.test(next.pathname)) break;
        continue;
      }
      break;
    }
  } catch (err) {
    return sendJson(res, 502, { error: 'resolve_failed', message: err.message, url: target.href });
  }
  return sendJson(res, 200, { url: cur });
}

/* ---------- statische bestanden ---------- */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};
/* Alleen deze paden zijn publiek; server.js, data-store, .git en documentatie blijven onzichtbaar. */
const STATIC_FILES = new Set(['/index.html', '/manifest.webmanifest', '/sw.js']);
const STATIC_DIRS = ['/assets/', '/icons/'];

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'method_not_allowed' });
  // De app gebruikt de API; data/*.json wijst naar dezelfde live bestanden (fallback voor oude clients).
  const dm = pathname.match(/^\/data\/(notes|route|suggestions|places)\.json$/);
  if (dm) return apiDoc(req, res, dm[1]);
  if (pathname.includes('\\') || pathname.split('/').includes('..')) return notFound(res);
  pathname = path.posix.normalize(pathname);
  if (pathname === '/' || pathname === '/share' || pathname === '/share/') pathname = '/index.html';
  const allowed = STATIC_FILES.has(pathname) || STATIC_DIRS.some((d) => pathname.startsWith(d));
  if (!allowed || pathname.includes('\0') || /(^|\/)\./.test(pathname)) return notFound(res);
  const file = path.join(APP_DIR, pathname);
  if (!file.startsWith(APP_DIR + path.sep)) return notFound(res);
  let st;
  try { st = await fsp.stat(file); } catch { return notFound(res); }
  if (!st.isFile()) return notFound(res);
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const headers = {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    ETag: etag,
    // Alles revalideren: de service worker regelt offline gebruik, en zo komen updates altijd binnen.
    'Cache-Control': 'no-cache',
  };
  if (pathname === '/sw.js') headers['Service-Worker-Allowed'] = '/';
  if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
  const buf = await fsp.readFile(file);
  send(res, 200, buf, headers);
}
const notFound = (res) => send(res, 404, 'Niet gevonden\n', { 'Content-Type': 'text/plain; charset=utf-8' });

/* ---------- server ---------- */

/* Publiek = via Tailscale Funnel of via Cloudflare Tunnel (nz.rickable.io). Beide proxies zetten hun header zelf,
   een bezoeker kan hem niet weghalen. Rechtstreeks via het tailnet of het LAN ontbreken ze: dan mag bewerken. */
const isPublic = (req) => req.headers['tailscale-funnel-request'] !== undefined || req.headers['cf-connecting-ip'] !== undefined;

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: 'bad_url' }); }
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { return sendJson(res, 400, { error: 'bad_url' }); }

  /* Publieke link via Tailscale Funnel: alleen lezen. tailscaled zet deze header zelf op elk Funnel-verzoek
     (een bezoeker kan hem dus niet weghalen); verzoeken uit het tailnet hebben hem niet. */
  if (isPublic(req)) {
    res.setHeader('X-NZR-Read-Only', '1');
    if (ADMIN_URL) res.setHeader('X-NZR-Admin-Url', ADMIN_URL);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 403, { error: 'read_only', message: 'Publieke link: alleen lezen. Bewerken kan via Tailscale.' });
    }
    if (p === '/api/resolve') return sendJson(res, 403, { error: 'read_only' });
    if (p === '/api/health') return sendJson(res, 200, { status: 'ok', readOnly: true });
  }

  if (p.startsWith('/api/')) {
    const m = p.match(/^\/api\/(notes|route|suggestions|places)$/);
    if (m) return apiDoc(req, res, m[1]);
    if (p === '/api/suggestions/import') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      return apiSuggestionsImport(req, res);
    }
    if (p === '/api/route/undo') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      return apiRouteUndo(req, res);
    }
    if (p === '/api/places/import') {
      if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' });
      return apiPlacesImport(req, res);
    }
    if (p === '/api/health') return apiHealth(req, res);
    if (p === '/api/resolve' && req.method === 'GET') return apiResolve(req, res, url);
    return sendJson(res, 404, { error: 'not_found' });
  }
  return serveStatic(req, res, p);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    log('fout:', req.method, req.url, err.stack || err);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.status === 413 ? 'too_large' : 'server_error' });
    else res.destroy();
  });
});
server.keepAliveTimeout = 65000;

async function main() {
  await seed();
  await migrateOnStart();
  server.listen(PORT, HOST, () => log(`NZ-roadtrip ${VERSION} luistert op http://${HOST}:${PORT}  DATA_DIR=${DATA_DIR}`));
}

function shutdown(sig) {
  log(`${sig} ontvangen, stoppen…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

main().catch((err) => { console.error(err); process.exit(1); });
