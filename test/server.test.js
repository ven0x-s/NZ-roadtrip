// Rooktest voor de server: `npm test`. Start server.js op een vrije poort met een tijdelijke DATA_DIR.
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'nzr-test-'));
let proc;

before(async () => {
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, BACKUP_KEEP: '2', ADMIN_URL: 'https://admin.example.ts.net:8443' }, stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(BASE + '/api/health')).ok) return; } catch { /* nog niet klaar */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server start niet');
});
after(() => { proc.kill(); fs.rmSync(DATA, { recursive: true, force: true }); });

const put = (name, body, etag) => fetch(`${BASE}/api/${name}`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : {}) }, body: JSON.stringify(body),
});

test('health en seed', async () => {
  const j = await (await fetch(BASE + '/api/health')).json();
  assert.equal(j.status, 'ok');
  assert.ok(fs.existsSync(path.join(DATA, 'notes.json')));
  assert.ok(fs.existsSync(path.join(DATA, 'route.json')));
});

test('opslaan, conflict en backups', async () => {
  const r = await fetch(BASE + '/api/notes');
  const etag = r.headers.get('etag');
  const doc = await r.json();
  assert.equal((await put('notes', doc)).status, 428);

  doc.tekapo = { ...(doc.tekapo || {}), notes: 'A' };
  const a = await put('notes', doc, etag);
  assert.equal(a.status, 200);
  const newTag = (await a.json()).etag;

  const b = await put('notes', { ...doc, extra: {} }, etag); // oude etag
  assert.equal(b.status, 412);
  const conflict = await b.json();
  assert.equal(conflict.etag, newTag);
  assert.equal(conflict.data.tekapo.notes, 'A');

  for (let i = 0; i < 3; i++) {
    const cur = await fetch(BASE + '/api/notes');
    const d = await cur.json(); d.tekapo.notes = 'v' + i;
    assert.equal((await put('notes', d, cur.headers.get('etag'))).status, 200);
  }
  const backups = fs.readdirSync(path.join(DATA, 'backups')).filter((f) => f.startsWith('notes-'));
  assert.equal(backups.length, 2);
  assert.equal(fs.readdirSync(DATA).filter((f) => f.includes('.tmp-')).length, 0);
});

test('route validatie', async () => {
  const r = await fetch(BASE + '/api/route');
  const route = await r.json();
  route.stops[1].id = route.stops[0].id;
  assert.equal((await put('route', route, r.headers.get('etag'))).status, 422);
});

test('statische bestanden en afscherming', async () => {
  assert.equal((await fetch(BASE + '/')).status, 200);
  assert.equal((await fetch(BASE + '/share?share_text=x')).status, 200);
  assert.equal((await fetch(BASE + '/sw.js')).status, 200);
  for (const p of ['/server.js', '/package.json', '/.git/config', '/assets/%2e%2e/server.js']) {
    assert.equal((await fetch(BASE + p)).status, 404, p);
  }
});

test('suggesties: import voegt samen en behoudt status', async () => {
  const imp = (body) => fetch(BASE + '/api/suggestions/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const item = { id: 'tk-1', type: 'viewpoint', title: 'Mount John', description: 'Uitzicht', links: [{ url: 'https://example.com', kind: 'blog', title: 'x' }], tags: [] };
  let r = await imp({ stops: { tekapo: [item], nergens: [item] } });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.added, 1);
  assert.deepEqual(j.skippedStops, ['nergens']);

  const g = await fetch(BASE + '/api/suggestions');
  const doc = await g.json();
  assert.equal(doc.tekapo[0].status, 'nieuw');
  doc.tekapo[0].status = 'verborgen';
  assert.equal((await put('suggestions', doc, g.headers.get('etag'))).status, 200);

  r = await imp({ tekapo: [{ ...item, description: 'Nieuw', status: 'nieuw' }] });
  j = await r.json();
  assert.equal(j.updated, 1);
  const after = await (await fetch(BASE + '/api/suggestions')).json();
  assert.equal(after.tekapo[0].description, 'Nieuw');
  assert.equal(after.tekapo[0].status, 'verborgen');
  assert.equal((await imp({ tekapo: [{ id: 'x', type: 'feest', title: 'y' }] })).status, 422);
});

test('plekken: import vervangt per stop, valideert https en lengte', async () => {
  const imp = (body) => fetch(BASE + '/api/places/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const tek = { tagline: 'Sterren', photos: [{ url: 'https://upload.wikimedia.org/x.jpg', credit: 'A', license: 'CC BY-SA 4.0' }], sources: [{ url: 'https://example.org', title: 'Bron' }], facts: [{ label: 'Hoogte', value: '710 m' }] };
  let r = await imp({ stops: { tekapo: tek, nergens: {} } });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.equal(j.added, 1);
  assert.deepEqual(j.skippedStops, ['nergens']);
  r = await imp({ tekapo: { tagline: 'Alleen dit' } });
  j = await r.json();
  assert.equal(j.replaced, 1);
  const doc = await (await fetch(BASE + '/api/places')).json();
  assert.deepEqual(doc.tekapo, { tagline: 'Alleen dit' });
  assert.equal((await imp({ tekapo: { photos: [{ url: 'http://onveilig.nl/a.jpg' }] } })).status, 422);
  assert.equal((await imp({ tekapo: { sources: [{ url: 'javascript:alert(1)' }] } })).status, 422);
  assert.equal((await imp({ tekapo: { tagline: 'x'.repeat(301) } })).status, 422);
  assert.equal((await fetch(BASE + '/data/places.json')).status, 200);
  const health = await (await fetch(BASE + '/api/health')).json();
  assert.ok(health.docs.places && health.docs.places.etag);
});

/* ---- Reis beheren ---- */
const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function recompute(route) { let cur = route.stops[0].from; for (const s of route.stops) { s.from = cur; s.to = addDays(cur, s.nights); cur = s.to; } return route; }
async function getRoute() { const r = await fetch(BASE + '/api/route'); return { etag: r.headers.get('etag'), doc: await r.json() }; }

test('route: strengere validatie (data, ids, NZ-grenzen)', async () => {
  const { etag, doc } = await getRoute();
  const bad = async (mut, re) => {
    const d = structuredClone(doc); mut(d);
    const r = await put('route', d, etag);
    assert.equal(r.status, 422, re.source);
    assert.match((await r.json()).message, re);
  };
  await bad((d) => { d.stops[1].nights += 1; }, /klopt niet met from/);
  await bad((d) => { d.stops[2].from = addDays(d.stops[2].from, 1); d.stops[2].to = addDays(d.stops[2].to, 1); }, /vorige stop eindigt/);
  await bad((d) => { d.stops[0].lat = 52.37; d.stops[0].lng = 4.89; }, /niet in Nieuw-Zeeland/);
  await bad((d) => { d.deleted = [{ ...d.stops[3] }]; }, /dubbele stop id/);
  await bad((d) => { d.stops[0].id = 'Met Spatie'; }, /id nodig/);
  await bad((d) => { d.stops[0].activities[0].lat = 0; }, /activiteit .* Nieuw-Zeeland/);
});

test('route: invoegen, verlengen, verwijderen naar deleted en ongedaan maken', async () => {
  let { etag, doc } = await getRoute();
  const before = structuredClone(doc);
  doc.stops.splice(1, 0, { id: 'akaroa', island: 'zuid', name: 'Akaroa', from: '', to: '', nights: 1, lat: -43.8, lng: 172.97, activities: [] });
  doc.stops[3].nights += 1;
  const [gone] = doc.stops.splice(5, 1);
  doc.deleted = [{ ...gone, deletedAt: '2026-11-28', deletedIndex: 5 }];
  recompute(doc);
  doc.ferry.date = doc.stops.find((s) => s.island === 'noord').from;
  let r = await put('route', doc, etag);
  assert.equal(r.status, 200, JSON.stringify(await r.clone().json()));
  etag = (await r.json()).etag;
  const saved = (await getRoute()).doc;
  assert.equal(saved.stops[1].id, 'akaroa');
  assert.equal(saved.deleted[0].id, gone.id);
  // einddatum: +1 (Akaroa) +1 (verlengd) - nachten van de verwijderde stop
  assert.equal(saved.stops.at(-1).to, addDays(before.stops.at(-1).to, 2 - gone.nights));

  assert.equal((await fetch(BASE + '/api/route/undo', { method: 'POST' })).status, 428);
  assert.equal((await fetch(BASE + '/api/route/undo', { method: 'POST', headers: { 'If-Match': '"oud"' } })).status, 412);
  r = await fetch(BASE + '/api/route/undo', { method: 'POST', headers: { 'If-Match': etag } });
  assert.equal(r.status, 200);
  const undone = (await getRoute()).doc;
  assert.equal(undone.stops.length, before.stops.length);
  assert.equal(undone.stops[1].id, before.stops[1].id);
  assert.ok(!undone.deleted || !undone.deleted.length);
});

test('notities: oude datumsleutels worden bij opslaan omgezet naar stop@dag', async () => {
  const r = await fetch(BASE + '/api/notes');
  const doc = await r.json();
  const route = (await getRoute()).doc;
  const s = route.stops[3];
  doc._days = { ...(doc._days || {}), [addDays(s.from, 1)]: { items: [{ id: 'x1', text: 'Oud', done: false }], note: '' } };
  doc[s.id] = { ...(doc[s.id] || {}), notes: '', campings: [], links: [{ id: 'lx', url: 'https://example.com', day: s.from }] };
  assert.equal((await put('notes', doc, r.headers.get('etag'))).status, 200);
  const after = await (await fetch(BASE + '/api/notes')).json();
  assert.ok(after._days[`${s.id}@1`], 'dagplanning omgezet');
  assert.equal(after._days[addDays(s.from, 1)], undefined);
  assert.equal(after[s.id].links[0].day, `${s.id}@0`);
});

test('publieke link (Tailscale Funnel): alleen lezen', async () => {
  const F = { 'Tailscale-Funnel-Request': '?1' };
  const g = await fetch(BASE + '/api/notes', { headers: F });
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('x-nzr-read-only'), '1');
  assert.equal(g.headers.get('x-nzr-admin-url'), 'https://admin.example.ts.net:8443');
  const etag = g.headers.get('etag');
  const doc = await g.json();
  const p = await fetch(BASE + '/api/notes', { method: 'PUT', headers: { ...F, 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(doc) });
  assert.equal(p.status, 403);
  for (const u of ['/api/suggestions/import', '/api/places/import', '/api/route/undo']) {
    assert.equal((await fetch(BASE + u, { method: 'POST', headers: F, body: '{}' })).status, 403, u);
  }
  assert.equal((await fetch(BASE + '/api/resolve?url=https://www.instagram.com/share/x', { headers: F })).status, 403);
  const h = await (await fetch(BASE + '/api/health', { headers: F })).json();
  assert.equal(h.dataDir, undefined);
  assert.equal((await fetch(BASE + '/', { headers: F })).status, 200);
  // Cloudflare Tunnel (nz.rickable.io) is ook publiek.
  const c = await fetch(BASE + '/api/notes', { method: 'PUT', headers: { 'Cf-Connecting-IP': '203.0.113.9', 'Content-Type': 'application/json', 'If-Match': etag }, body: JSON.stringify(doc) });
  assert.equal(c.status, 403);
  // Zonder de header (tailnet) blijft alles gewoon bewerkbaar.
  const t = await fetch(BASE + '/api/notes');
  assert.equal(t.headers.get('x-nzr-read-only'), null);
  assert.equal(t.headers.get('x-nzr-admin-url'), null);
});
