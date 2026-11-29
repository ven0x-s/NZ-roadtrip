/* Nieuw-Zeeland per camper: kaart, dagplanning, stops, campings en reels.
   Opslag via de eigen server (api/notes); op een statische host (GitHub Pages) alleen lezen. */
(() => {
  'use strict';

  const KEY = { draft: 'nzr.draft.', island: 'nzr.island', view: 'nzr.view', mapMin: 'nzr.mapmin', tag: 'nzr.tag' };
  const STATUS = { idee: 'Idee', favoriet: 'Favoriet', geboekt: 'Geboekt' };
  const TAGS = { '': 'Geen', uitzicht: 'Uitzicht', wandeling: 'Wandeling', eten: 'Eten en drinken', activiteit: 'Activiteit', camping: 'Camping', tip: 'Tip' };
  const TZ = 'Pacific/Auckland';
  const DAYS_KEY = '_days';
  const SUGG_TYPE = { activity: 'Activiteit', food: 'Eten', viewpoint: 'Uitzicht', walk: 'Wandeling', tip: 'Tip', camp: 'Camping' };
  const LINK_KIND = { blog: 'Blog', reddit: 'Reddit', instagram: 'Instagram', tiktok: 'TikTok', youtube: 'YouTube', official: 'Officieel', other: 'Link' };

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* geen opslag */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* geen opslag */ } },
  };

  const state = {
    route: null,
    stops: [],
    byId: {},
    days: [],
    dayByDate: {},
    dayByKey: {},
    routeSrv: null,      // { data, etag } van route.json op de server
    admin: null,         // concept tijdens "Reis beheren"
    notes: {},           // wat de app toont (inclusief nog niet bevestigde wijzigingen)
    sugg: {},            // ideeën van het web per stop (suggestions.json)
    places: {},          // achtergrondinfo per stop (places.json), alleen lezen in de app
    srv: {},             // per document { data, etag }: laatst bekende versie op de server
    showHidden: new Set(),
    api: false,          // draait er een server met api/notes?
    offline: false,
    readOnly: false,     // publieke link (Tailscale Funnel): alleen meekijken
    island: store.get(KEY.island) || 'zuid',
    view: store.get(KEY.view) === 'stops' ? 'stops' : 'days',
    sel: null,           // { type: 'stop' | 'day', id }
    picking: null,
    openMedia: new Set(),
    pendingRender: false,
  };
  const canWrite = () => state.api && !state.offline && !state.readOnly;

  /* ---------- kleine helpers ---------- */
  const $ = (s, r = document) => r.querySelector(s);
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const uid = (p) => p + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const safeUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
  const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u; } };
  const plural = (n, one, more) => `${n} ${n === 1 ? one : more}`;

  /* Datums zijn kalenderdagen (JJJJ-MM-DD); rekenen in UTC voorkomt zomertijdfouten. */
  const isoDay = (d) => d.toISOString().slice(0, 10);
  const addDays = (iso, n) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return isoDay(d); };
  const diffDays = (a, b) => Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 864e5);
  const localDate = () => new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const todayNZ = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

  const fmtS = new Intl.DateTimeFormat('nl-NL', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  const fmtL = new Intl.DateTimeFormat('nl-NL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  const fmtDate = (iso) => fmtS.format(new Date(iso + 'T00:00:00Z')).replace(/\./g, '');
  const fmtLong = (iso) => fmtL.format(new Date(iso + 'T00:00:00Z'));
  const range = (s) => `${fmtDate(s.from)} – ${fmtDate(s.to)}`;
  const nightsLabel = (n) => plural(n, 'nacht', 'nachten');

  function km(a, b) {
    const R = 6371, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(x)));
  }
  const gmapsDir = (to, from) => `https://www.google.com/maps/dir/?api=1${from ? `&origin=${from.lat},${from.lng}` : ''}&destination=${to.lat},${to.lng}&travelmode=driving`;

  let toastTimer;
  function toast(msg, isErr = false, opts = {}) {
    const t = $('#toast');
    t.replaceChildren(h('span', { text: msg }));
    if (opts.action) t.append(h('button', { type: 'button', text: opts.action, onclick: () => { t.hidden = true; opts.onAction(); } }));
    t.classList.toggle('err', isErr);
    t.hidden = false;
    clearTimeout(toastTimer);
    if (!opts.sticky) toastTimer = setTimeout(() => { t.hidden = true; }, opts.ms || (isErr ? 7000 : 2600));
  }

  /* ---------- notities lezen (zonder iets te veranderen) ---------- */
  function peek(stopId) {
    const e = isObj(state.notes[stopId]) ? state.notes[stopId] : {};
    return {
      notes: typeof e.notes === 'string' ? e.notes : '',
      links: Array.isArray(e.links) ? e.links : [],
      campings: Array.isArray(e.campings) ? e.campings : [],
    };
  }
  function peekDay(d) {
    const all = isObj(state.notes[DAYS_KEY]) ? state.notes[DAYS_KEY] : {};
    const date = isObj(all[d.key]) ? d.key : d.date;
    const e = isObj(all[date]) ? all[date] : {};
    return { items: Array.isArray(e.items) ? e.items : [], note: typeof e.note === 'string' ? e.note : '' };
  }
  /* ---------- en aanpassen (binnen een save-mutatie) ---------- */
  function entry(doc, stopId) {
    const e = isObj(doc[stopId]) ? doc[stopId] : (doc[stopId] = {});
    if (typeof e.notes !== 'string') e.notes = '';
    if (!Array.isArray(e.links)) e.links = [];
    if (!Array.isArray(e.campings)) e.campings = [];
    return e;
  }
  function dayEntry(doc, d) {
    const all = isObj(doc[DAYS_KEY]) ? doc[DAYS_KEY] : (doc[DAYS_KEY] = {});
    if (!isObj(all[d.key]) && isObj(all[d.date])) { all[d.key] = all[d.date]; delete all[d.date]; } // oude sleutel op datum
    const date = d.key;
    const e = isObj(all[date]) ? all[date] : (all[date] = {});
    if (!Array.isArray(e.items)) e.items = [];
    if (typeof e.note !== 'string') e.note = '';
    return e;
  }
  function plannedRefs() {
    const out = new Map();
    const all = isObj(state.notes[DAYS_KEY]) ? state.notes[DAYS_KEY] : {};
    for (const [date, e] of Object.entries(all)) {
      const dt = keyDate(date);
      if (dt && Array.isArray(e?.items)) e.items.forEach((it) => { if (it.ref) out.set(it.ref, dt); });
    }
    return out;
  }

  /* Dagsleutel of (oude) datum naar de huidige datum van die dag; null als de dag niet (meer) in de reis zit. */
  function keyDate(k) {
    if (!k) return null;
    if (state.dayByKey[k]) return state.dayByKey[k].date;
    return /^\d{4}-\d{2}-\d{2}$/.test(k) && state.dayByDate[k] ? k : null;
  }
  const linkDate = (l) => keyDate(l.day);

  /* ---------- server ---------- */
  async function apiGet(name) {
    const r = await fetch('api/' + name, { cache: 'no-store', headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('status ' + r.status);
    const etag = r.headers.get('ETag');
    if (!etag) throw new Error('geen ETag');
    if (r.headers.get('X-NZR-Read-Only') === '1') state.readOnly = true;
    const adminUrl = r.headers.get('X-NZR-Admin-Url');
    if (adminUrl && /^https:\/\//.test(adminUrl)) state.adminUrl = adminUrl;
    return { data: await r.json(), etag, offline: r.headers.get('X-NZR-Offline') === '1' };
  }

  async function loadData() {
    try {
      const [route, notes, sugg, places] = await Promise.all([apiGet('route'), apiGet('notes'), apiGet('suggestions').catch(() => null), apiGet('places').catch(() => null)]);
      state.placesEtag = places ? places.etag : null;
      state.routeSrv = { data: route.data, etag: route.etag };
      state.api = true;
      state.offline = route.offline || notes.offline;
      state.srv.notes = { data: notes.data, etag: notes.etag };
      if (sugg) state.srv.suggestions = { data: sugg.data, etag: sugg.etag };
      return { route: route.data, notes: notes.data, sugg: sugg ? sugg.data : {}, places: places ? places.data : {} };
    } catch {
      // Geen server (bijvoorbeeld GitHub Pages): lees de bestanden uit de repository, alleen lezen.
      state.api = false;
      const [r, n, g, pl] = await Promise.all([
        fetch('data/route.json', { cache: 'no-store' }),
        fetch('data/notes.json', { cache: 'no-store' }).catch(() => null),
        fetch('data/suggestions.json', { cache: 'no-store' }).catch(() => null),
        fetch('data/places.json', { cache: 'no-store' }).catch(() => null),
      ]);
      if (!r.ok) throw new Error('route');
      state.offline = r.headers.get('X-NZR-Offline') === '1';
      return { route: await r.json(), notes: n && n.ok ? await n.json() : {}, sugg: g && g.ok ? await g.json().catch(() => ({})) : {}, places: pl && pl.ok ? await pl.json().catch(() => ({})) : {} };
    }
  }

  /* Haalt wijzigingen van een ander apparaat op, bijvoorbeeld als de app weer in beeld komt. */
  let refreshing = false;
  async function refresh() {
    if (!state.api || refreshing || pendingSaves) return;
    refreshing = true;
    try {
      const [n, g, pl, rt] = await Promise.all([apiGet('notes'), apiGet('suggestions').catch(() => null), apiGet('places').catch(() => null), apiGet('route').catch(() => null)]);
      const wasOffline = state.offline;
      state.offline = n.offline;
      let changed = false;
      if (!n.offline && n.etag !== state.srv.notes?.etag) {
        state.srv.notes = { data: n.data, etag: n.etag };
        state.notes = clone(n.data);
        changed = true;
      }
      if (g && !g.offline && g.etag !== state.srv.suggestions?.etag) {
        state.srv.suggestions = { data: g.data, etag: g.etag };
        state.sugg = clone(g.data);
        changed = true;
      }
      if (pl && !pl.offline && pl.etag !== state.placesEtag) {
        state.placesEtag = pl.etag;
        state.places = isObj(pl.data) ? pl.data : {};
        changed = true;
      }
      if (rt && !rt.offline && state.routeSrv && rt.etag !== state.routeSrv.etag) {
        // Route aangepast op een ander apparaat. Tijdens beheren niet zomaar vervangen, wel melden.
        state.routeSrv = { data: rt.data, etag: rt.etag };
        if (state.admin) state.admin.remote = rt.etag !== state.admin.etag;
        else applyRoute(rt.data);
        changed = true;
      }
      if (changed || wasOffline !== state.offline) rerender();
      updateNet();
    } catch {
      const was = state.offline;
      state.offline = true; updateNet();
      if (!was) rerender();
    } finally { refreshing = false; }
  }

  /* Elke wijziging is een functie die het hele notitiebestand aanpast. Bij een conflict (iemand anders
     sloeg net op) wordt dezelfde functie opnieuw toegepast op de nieuwste versie, zodat niets verloren gaat. */
  let queue = Promise.resolve();
  let pendingSaves = 0;
  const LOCAL = { notes: () => state.notes, suggestions: () => state.sugg };
  const setLocal = (doc, data) => { if (doc === 'notes') state.notes = data; else state.sugg = data; };
  function save(mutate, { optimistic = true, ok = 'Opgeslagen', doc: docName = 'notes' } = {}) {
    if (!canWrite() || !state.srv[docName]) {
      toast(state.api ? 'Geen verbinding met de server. Je kunt nu alleen lezen.' : 'Alleen lezen: deze versie van de site heeft geen opslag.', true);
      return Promise.resolve(false);
    }
    if (optimistic) { mutate(LOCAL[docName]()); rerender(); }
    pendingSaves++;
    const job = queue.then(async () => {
      let base = state.srv[docName];
      for (let attempt = 0; attempt < 4; attempt++) {
        const doc = clone(base.data);
        mutate(doc);
        let r;
        try {
          r = await fetch('api/' + docName, {
            method: 'PUT', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', 'If-Match': base.etag },
            body: JSON.stringify(doc),
          });
        } catch {
          throw new Error('Geen verbinding met de server. Niet opgeslagen, probeer het straks opnieuw.');
        }
        if (r.ok) { const j = await r.json(); state.srv[docName] = { data: doc, etag: j.etag }; return; }
        if (r.status === 412) { const j = await r.json(); base = state.srv[docName] = { data: j.data, etag: j.etag }; continue; }
        const j = await r.json().catch(() => ({}));
        throw new Error(j.message ? `Niet opgeslagen: ${j.message}` : `Opslaan mislukt (status ${r.status}). Probeer het opnieuw.`);
      }
      throw new Error('Er werd tegelijk op een ander apparaat bewerkt. Probeer het nog een keer.');
    });
    queue = job.catch(() => {});
    return job.then(() => {
      pendingSaves--;
      if (!pendingSaves) syncLocal();
      if (ok) toast(ok);
      return true;
    }, (err) => {
      pendingSaves--;
      toast(err.message, true);
      if (!pendingSaves && optimistic) syncLocal();
      return false;
    });
  }
  function syncLocal() {
    for (const d of Object.keys(state.srv)) setLocal(d, clone(state.srv[d].data));
    rerender();
  }

  function updateNet() {
    const p = $('#netpill');
    if (!state.api) { p.hidden = false; p.textContent = 'Alleen lezen'; p.title = 'Geen opslagserver gevonden'; }
    else if (state.readOnly) { p.hidden = false; p.textContent = 'Alleen lezen'; p.title = 'Publieke link: je kijkt mee, bewerken kan alleen via Tailscale'; }
    else if (state.offline) { p.hidden = false; p.textContent = 'Offline'; p.title = 'Je ziet de laatst opgeslagen versie; bewerken kan weer zodra er verbinding is'; }
    else p.hidden = true;
    $('#fabReel').hidden = !canWrite();
    // Publieke site: de knop wordt "Admin" en springt naar de bewerkbare Tailscale-link (thuis of met Tailscale aan).
    const ba = $('#btnAdmin');
    ba.hidden = state.readOnly && !state.adminUrl;
    if (state.readOnly && state.adminUrl) {
      ba.textContent = 'Admin';
      ba.setAttribute('aria-label', 'Naar de bewerkbare versie (via Tailscale)');
      ba.title = 'Opent de bewerkbare versie via Tailscale';
    }
  }

  /* ---------- kaart ---------- */
  let map, routeLayer, stopLayer, detailLayer;
  const TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
  const cssVar = (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

  function initMap() {
    map = L.map('map', { zoomControl: true, attributionControl: true });
    L.tileLayer(TILE_URL, {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(map);
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { drawRoute(); renderMap(); });
    routeLayer = L.layerGroup().addTo(map);
    stopLayer = L.layerGroup().addTo(map);
    detailLayer = L.layerGroup().addTo(map);
    map.on('click', (e) => {
      if (!state.picking) return;
      const cb = state.picking;
      stopPicking();
      cb(+e.latlng.lat.toFixed(5), +e.latlng.lng.toFixed(5));
    });
    map.setView([-41.5, 172.5], 5);
  }

  const visibleStops = () => (state.island === 'alles' ? state.stops : state.stops.filter((s) => s.island === state.island));
  const visibleDays = () => (state.island === 'alles' ? state.days : state.days.filter((d) => d.island === state.island));

  function drawRoute() {
    routeLayer.clearLayers();
    const z = state.stops.filter((s) => s.island === 'zuid').map((s) => [s.lat, s.lng]);
    const n = state.stops.filter((s) => s.island === 'noord').map((s) => [s.lat, s.lng]);
    const show = state.island;
    if (show !== 'noord' && z.length > 1) L.polyline(z, { color: cssVar('--route'), weight: 3, opacity: .9 }).addTo(routeLayer);
    if (show !== 'zuid' && n.length > 1) L.polyline(n, { color: cssVar('--route-n'), weight: 3, opacity: .9 }).addTo(routeLayer);
    const f = state.route.ferry;
    if (f && z.length && n.length && show === 'alles') {
      L.polyline([z[z.length - 1], f.from, f.to, n[0]], { color: cssVar('--muted'), weight: 2, dashArray: '4 7' })
        .bindTooltip(esc(`${f.name}, ${fmtDate(f.date)}. ${f.info}`), { sticky: true })
        .addTo(routeLayer);
    }
  }

  function selStop() {
    if (!state.sel) return null;
    return state.sel.type === 'stop' ? state.byId[state.sel.id] : state.dayByDate[state.sel.id]?.stop;
  }

  function drawStops() {
    stopLayer.clearLayers();
    const cur = selStop();
    visibleStops().forEach((s) => {
      const on = cur === s;
      const icon = L.divIcon({
        className: '', iconSize: [26, 26], iconAnchor: [13, 13],
        html: `<div class="mk ${s.island === 'noord' ? 'n' : ''} ${on ? 'on' : ''} ${cur && !on ? 'dim' : ''}">${s.seq}</div>`,
      });
      L.marker([s.lat, s.lng], { icon, zIndexOffset: on ? 1000 : 0, keyboard: true, title: s.name })
        .bindTooltip(esc(`${s.seq}. ${s.name}`), { direction: 'top', offset: [0, -12] })
        .on('click', () => go(state.view === 'days' ? { type: 'day', id: s.from } : { type: 'stop', id: s.id }))
        .addTo(stopLayer);
    });
  }

  function campMarkers(stopId) {
    peek(stopId).campings.forEach((c) => {
      if (typeof c.lat !== 'number' || typeof c.lng !== 'number') return;
      const icon = L.divIcon({ className: '', iconSize: [18, 18], iconAnchor: [9, 18], html: `<div class="cmk ${STATUS[c.status] ? c.status : 'idee'}"></div>` });
      L.marker([c.lat, c.lng], { icon, title: c.name })
        .bindTooltip(esc(`${c.name} (${STATUS[c.status] || 'Idee'})`), { direction: 'top', offset: [0, -16] })
        .addTo(detailLayer);
    });
  }

  let adminMapOn = false;
  function renderMap() {
    if (!map) return;
    if (state.view === 'admin' && state.admin && !state.sel) { drawAdminMap(); adminMapOn = true; return; }
    if (adminMapOn) { adminMapOn = false; drawRoute(); }
    detailLayer.clearLayers();
    drawStops();
    if (!state.sel) return;
    const actStyle = { radius: 6, color: cssVar('--route'), weight: 2, fillColor: cssVar('--panel'), fillOpacity: 1 };
    if (state.sel.type === 'stop') {
      const s = state.byId[state.sel.id];
      s.activities.forEach((a) => L.circleMarker([a.lat, a.lng], actStyle).bindTooltip(esc(a.name), { direction: 'top' }).addTo(detailLayer));
      campMarkers(s.id);
      return;
    }
    const d = state.dayByDate[state.sel.id];
    if (d.prev) {
      L.polyline([[d.prev.lat, d.prev.lng], [d.stop.lat, d.stop.lng]], { color: cssVar('--hot'), weight: 5, opacity: .85 }).addTo(detailLayer);
    }
    planItems(d).forEach((it, i) => {
      if (!it.act) return;
      L.marker([it.act.lat, it.act.lng], {
        icon: L.divIcon({ className: '', iconSize: [22, 22], iconAnchor: [11, 11], html: `<div class="amk ${it.done ? 'done' : ''}">${i + 1}</div>` }),
      }).bindTooltip(esc(it.text), { direction: 'top', offset: [0, -10] }).addTo(detailLayer);
    });
    campMarkers(d.stop.id);
  }

  function fitSelection() {
    if (!map) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!state.sel) {
      const pts = visibleStops().map((s) => [s.lat, s.lng]);
      if (pts.length) map.fitBounds(pts, { padding: [30, 30] });
      return;
    }
    let pts;
    if (state.sel.type === 'stop') {
      const s = state.byId[state.sel.id];
      pts = [[s.lat, s.lng], ...s.activities.map((a) => [a.lat, a.lng])];
      const prev = state.stops[state.stops.indexOf(s) - 1];
      if (prev && prev.island === s.island) pts.push([prev.lat, prev.lng]);
      peek(s.id).campings.forEach((c) => { if (typeof c.lat === 'number') pts.push([c.lat, c.lng]); });
    } else {
      const d = state.dayByDate[state.sel.id];
      pts = [[d.stop.lat, d.stop.lng]];
      if (d.prev) pts.push([d.prev.lat, d.prev.lng]);
      planItems(d).forEach((it) => { if (it.act) pts.push([it.act.lat, it.act.lng]); });
      if (pts.length === 1) d.stop.activities.forEach((a) => pts.push([a.lat, a.lng]));
    }
    map.flyToBounds(pts, { padding: [40, 40], maxZoom: 12, duration: reduce ? 0 : 0.6 });
  }

  function startPicking(cb) {
    state.picking = cb;
    document.body.classList.add('picking');
    $('#pickbar').hidden = false;
    if (matchMedia('(max-width: 860px)').matches) window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function stopPicking() {
    state.picking = null;
    document.body.classList.remove('picking');
    $('#pickbar').hidden = true;
  }

  /* Leest coördinaten uit een Google Maps link, als die erin staan. */
  function coordsFromUrl(u) {
    if (!u) return null;
    const pats = [/@(-?\d+\.\d+),(-?\d+\.\d+)/, /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/, /[?&](?:q|ll|query|destination)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/];
    for (const p of pats) {
      const m = u.match(p);
      if (m) { const lat = +m[1], lng = +m[2]; if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return { lat, lng }; }
    }
    return null;
  }

  /* ---------- reels, video's en links ---------- */

  /* Haalt de eerste link uit geplakte tekst (Instagram deelt vaak "tekst + link"). */
  function extractUrl(text) {
    const s = String(text || '').trim();
    const m = s.match(/https?:\/\/[^\s<>"']+/i);
    if (m) return m[0].replace(/[),.!?]+$/, '');
    const b = s.match(/(?:www\.|m\.)?(?:instagram\.com|instagr\.am|youtu\.be|youtube\.com|tiktok\.com)\/[^\s<>"']+/i);
    return b ? 'https://' + b[0].replace(/[),.!?]+$/, '') : null;
  }

  /* Maakt van elke variant één nette link: zonder ?igsh= en utm-rommel, /reels/ wordt /reel/. */
  function parseMedia(input) {
    const raw = extractUrl(input);
    if (!raw) return null;
    let u;
    try { u = new URL(raw); } catch { return null; }
    if (!/^https?:$/.test(u.protocol)) return null;
    const hn = u.hostname.toLowerCase().replace(/^(www|m)\./, '');
    const parts = u.pathname.split('/').filter(Boolean);

    if (hn === 'instagram.com' || hn === 'instagr.am') {
      if (parts[0] === 'share' && parts.length >= 2) {
        return { kind: 'instagram', url: `https://www.instagram.com/${parts.join('/')}/`, needsResolve: true };
      }
      const i = parts.findIndex((p) => /^(p|reel|reels|tv)$/i.test(p));
      if (i >= 0 && parts[i + 1] && /^[\w-]{5,}$/.test(parts[i + 1])) {
        let t = parts[i].toLowerCase();
        if (t === 'reels') t = 'reel';
        const id = parts[i + 1];
        return { kind: 'instagram', igType: t, id, url: `https://www.instagram.com/${t}/${id}/` };
      }
      return { kind: 'link', url: `https://www.instagram.com/${parts.join('/')}${parts.length ? '/' : ''}` };
    }
    if (hn === 'youtu.be' || hn.endsWith('youtube.com')) {
      let id = null, short = false;
      if (hn === 'youtu.be') id = parts[0];
      else if (u.searchParams.get('v')) id = u.searchParams.get('v');
      else if (/^(shorts|embed|live|v)$/.test(parts[0] || '')) { id = parts[1]; short = parts[0] === 'shorts'; }
      if (id && /^[\w-]{11}$/.test(id)) {
        return { kind: 'youtube', id, short, url: short ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}` };
      }
    }
    if (hn.endsWith('tiktok.com')) {
      const vi = parts.indexOf('video');
      const id = vi >= 0 && /^\d{8,25}$/.test(parts[vi + 1] || '') ? parts[vi + 1] : null;
      return { kind: 'tiktok', id, url: `https://${u.hostname.replace(/^m\./, 'www.')}${u.pathname}` };
    }
    return { kind: 'link', url: u.href };
  }

  /* Voor oudere items zonder 'kind' veld. */
  function mediaOf(link) {
    const p = parseMedia(link.url) || { kind: 'link', url: link.url };
    return { ...p, url: safeUrl(link.url) ? p.url : null };
  }

  const KIND_LABEL = { instagram: 'Instagram', youtube: 'YouTube', tiktok: 'TikTok' };
  const isVideo = (l) => ['instagram', 'youtube', 'tiktok'].includes(mediaOf(l).kind);

  function mediaEmbed(m) {
    if (m.kind === 'instagram' && m.id) {
      return h('div', { class: 'embed ig' }, h('iframe', {
        src: `https://www.instagram.com/p/${m.id}/embed/`, title: 'Instagram reel', loading: 'lazy',
        allow: 'encrypted-media; picture-in-picture; clipboard-write', allowfullscreen: true, scrolling: 'no',
      }));
    }
    if (m.kind === 'tiktok' && m.id) {
      return h('div', { class: 'embed tt' }, h('iframe', {
        src: `https://www.tiktok.com/embed/v2/${m.id}`, title: 'TikTok video', loading: 'lazy',
        allow: 'encrypted-media; picture-in-picture; fullscreen', allowfullscreen: true,
      }));
    }
    if (m.kind === 'youtube') {
      return h('div', { class: 'embed yt' + (m.short ? ' short' : '') }, h('iframe', {
        src: `https://www.youtube-nocookie.com/embed/${m.id}?autoplay=1&rel=0`, title: 'YouTube video', loading: 'lazy',
        allow: 'accelerometer; autoplay; encrypted-media; gyroscope; picture-in-picture; fullscreen', allowfullscreen: true,
      }));
    }
    return null;
  }

  const canEmbedMedia = (m) => Boolean(m && (((m.kind === 'instagram' || m.kind === 'tiktok') && m.id) || m.kind === 'youtube'));

  function mediaCard(stopId, l, opts = {}) {
    const m = mediaOf(l);
    const label = KIND_LABEL[m.kind] || host(l.url);
    const open = state.openMedia.has(l.id);
    const canEmbed = canEmbedMedia(m);
    const toggle = () => { if (open) state.openMedia.delete(l.id); else state.openMedia.add(l.id); rerender(); };
    const day = state.dayByDate[linkDate(l)];

    const badge = m.kind === 'youtube'
      ? h('button', { type: 'button', class: 'thumb', 'aria-label': 'Video afspelen', onclick: toggle },
        h('img', { src: `https://i.ytimg.com/vi/${m.id}/mqdefault.jpg`, alt: '', loading: 'lazy' }), h('span', { class: 'play', 'aria-hidden': 'true' }))
      : h('span', { class: 'mbadge ' + m.kind, 'aria-hidden': 'true', text: m.kind === 'instagram' ? '▶' : m.kind === 'tiktok' ? '♪' : '↗' });

    const card = h('div', { class: 'card media' + (open ? ' open' : '') },
      h('div', { class: 'media-row' },
        badge,
        h('div', { class: 'media-main' },
          h('span', { class: 'card-title', text: l.title || (m.kind === 'link' ? host(l.url) : `${label} ${m.igType === 'p' ? 'post' : m.kind === 'instagram' ? 'reel' : 'video'}`) }),
          h('span', { class: 'chips left' },
            h('span', { class: 'tag', text: label }),
            l.tag && TAGS[l.tag] ? h('span', { class: 'tag t-' + l.tag, text: TAGS[l.tag] }) : null,
            opts.showDay && day ? h('span', { class: 'tag', text: fmtDate(day.date) }) : null,
            opts.showStop ? h('span', { class: 'tag', text: state.byId[stopId]?.name || '' }) : null))));
    if (open && canEmbed) card.append(mediaEmbed(m));
    const actions = h('div', { class: 'card-actions' });
    if (canEmbed) actions.append(h('button', { type: 'button', class: 'small', text: open ? 'Sluiten' : 'Bekijk hier', onclick: toggle }));
    if (m.url) actions.append(h('a', { class: 'small', href: m.url, target: '_blank', rel: 'noopener', text: KIND_LABEL[m.kind] ? `Open in ${KIND_LABEL[m.kind]}` : 'Openen' }));
    if (canWrite()) {
      actions.append(confirmButton('Verwijder', () => save((doc) => {
        const e = entry(doc, stopId); e.links = e.links.filter((k) => k.id !== l.id);
      }, { ok: 'Verwijderd' })));
    }
    card.append(actions);
    return card;
  }

  /* ---------- reel dialoog ---------- */
  let reelParsed = null;
  let resolveSeq = 0;

  function whereOptions(def) {
    const sel = $('#reelWhere');
    sel.replaceChildren();
    state.stops.forEach((s) => {
      const g = h('optgroup', { label: `${s.seq}. ${s.name}` });
      g.append(h('option', { value: 'stop:' + s.id, text: `${s.name}: hele stop` }));
      state.days.filter((d) => d.stop === s).forEach((d) => {
        g.append(h('option', { value: 'day:' + d.date, text: `${fmtDate(d.date)} · dag ${d.n}${d.date === todayNZ() ? ' (vandaag)' : ''}` }));
      });
      sel.append(g);
    });
    sel.value = def;
    if (!sel.value) sel.selectedIndex = 1;
  }

  function defaultWhere() {
    if (state.sel?.type === 'day') return 'day:' + state.sel.id;
    if (state.sel?.type === 'stop') return 'stop:' + state.sel.id;
    const t = state.dayByDate[todayNZ()];
    return 'day:' + (t ? t.date : state.days[0].date);
  }

  function showReelPreview() {
    const box = $('#reelPreview');
    const info = $('#reelInfo');
    if (!reelParsed) { box.hidden = true; return; }
    box.hidden = false;
    const m = reelParsed;
    box.replaceChildren(
      h('span', { class: 'mbadge ' + m.kind, 'aria-hidden': 'true', text: m.kind === 'instagram' ? '▶' : m.kind === 'youtube' ? '▶' : m.kind === 'tiktok' ? '♪' : '↗' }),
      h('span', { class: 'reel-url' }, h('b', { text: KIND_LABEL[m.kind] || 'Link' }), h('span', { text: m.url })));
    info.textContent = m.needsResolve ? 'Deellink: de echte reel wordt opgezocht…' : '';
  }

  async function onReelInput() {
    const val = $('#reelUrl').value;
    reelParsed = parseMedia(val);
    $('#reelStatus').textContent = '';
    $('#reelStatus').className = 'dlg-status';
    showReelPreview();
    if (!val.trim()) $('#reelInfo').textContent = 'Tip: in Instagram op het papieren vliegtuigje tikken, dan Link kopiëren.';
    else if (!reelParsed) $('#reelInfo').textContent = 'Dit lijkt geen link. Plak een volledige link, bijvoorbeeld https://www.instagram.com/reel/…';
    if (reelParsed?.needsResolve && state.api) {
      const seq = ++resolveSeq;
      try {
        const r = await fetch('api/resolve?url=' + encodeURIComponent(reelParsed.url), { cache: 'no-store' });
        const j = await r.json();
        if (seq !== resolveSeq) return;
        const p = r.ok && j.url ? parseMedia(j.url) : null;
        if (p && !p.needsResolve) { reelParsed = p; showReelPreview(); }
        else { reelParsed.needsResolve = false; showReelPreview(); $('#reelInfo').textContent = 'Kon de reel niet opzoeken; hij wordt als link bewaard en opent gewoon in Instagram.'; }
      } catch {
        if (seq === resolveSeq && reelParsed) { reelParsed.needsResolve = false; showReelPreview(); $('#reelInfo').textContent = 'Kon de reel niet opzoeken; hij wordt als link bewaard.'; }
      }
    }
  }

  function openReel(prefill = '', where) {
    if (!canWrite()) { toast(state.api ? 'Offline: toevoegen kan weer zodra er verbinding is.' : 'Alleen lezen: deze versie van de site heeft geen opslag.', true); return; }
    const d = $('#reelDlg');
    $('#reelUrl').value = prefill;
    $('#reelCaption').value = '';
    $('#reelTag').value = store.get(KEY.tag) || '';
    whereOptions(where || defaultWhere());
    $('#reelSave').disabled = false;
    onReelInput();
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
    if (!prefill) setTimeout(() => $('#reelUrl').focus(), 50);
  }

  function bindReelDialog() {
    const tagSel = $('#reelTag');
    Object.entries(TAGS).forEach(([v, l]) => tagSel.append(h('option', { value: v, text: l })));
    $('#reelUrl').addEventListener('input', onReelInput);
    const paste = $('#reelPaste');
    if (!(navigator.clipboard && navigator.clipboard.readText)) paste.hidden = true;
    paste.addEventListener('click', async () => {
      try {
        const t = await navigator.clipboard.readText();
        $('#reelUrl').value = t; onReelInput();
      } catch { $('#reelInfo').textContent = 'Plakken werd geweigerd. Houd het veld ingedrukt en kies Plakken.'; $('#reelUrl').focus(); }
    });
    $('#reelCancel').addEventListener('click', () => $('#reelDlg').close());
    $('#fabReel').addEventListener('click', () => openReel());
    $('#reelForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const st = $('#reelStatus');
      if (!reelParsed) { st.className = 'dlg-status err'; st.textContent = 'Plak eerst een link.'; $('#reelUrl').focus(); return; }
      const where = $('#reelWhere').value;
      const day = where.startsWith('day:') ? where.slice(4) : null;
      const stopId = day ? state.dayByDate[day].stop.id : where.slice(5);
      const m = reelParsed;
      if (peek(stopId).links.some((l) => mediaOf(l).url === m.url)) {
        st.className = 'dlg-status err'; st.textContent = `Deze link staat al bij ${state.byId[stopId].name}.`; return;
      }
      const tag = $('#reelTag').value;
      store.set(KEY.tag, tag);
      const item = { id: uid('l'), url: m.url, kind: m.kind, title: $('#reelCaption').value.trim(), added: localDate() };
      if (tag) item.tag = tag;
      if (day) item.day = state.dayByDate[day].key;
      $('#reelSave').disabled = true;
      st.className = 'dlg-status'; st.textContent = 'Opslaan…';
      const ok = await save((doc) => {
        const e = entry(doc, stopId);
        if (!e.links.some((l) => l.id === item.id || l.url === item.url)) e.links.push(item);
      }, { optimistic: false, ok: m.kind === 'link' ? 'Link opgeslagen' : 'Reel opgeslagen' });
      $('#reelSave').disabled = false;
      if (!ok) { st.className = 'dlg-status err'; st.textContent = 'Niet opgeslagen. Controleer de verbinding en probeer het opnieuw.'; return; }
      $('#reelDlg').close();
      go(day ? { type: 'day', id: day } : { type: 'stop', id: stopId });
    });
  }

  /* Delen vanuit Instagram (Android, als app geïnstalleerd) komt binnen als ./share?share_text=… */
  function handleShareTarget() {
    const q = new URLSearchParams(location.search);
    const shared = [q.get('share_url'), q.get('share_text'), q.get('share_title')].filter(Boolean).join(' ');
    if (!q.has('share_url') && !q.has('share_text') && !q.has('share_title')) return false;
    const base = location.pathname.replace(/share\/?$/, '');
    history.replaceState(null, '', base + location.hash);
    openReel(extractUrl(shared) || shared);
    return true;
  }

  /* ---------- gedeelde onderdelen ---------- */
  function confirmButton(label, onConfirm) {
    let armed = false, timer;
    const b = h('button', { type: 'button', class: 'small danger', text: label });
    b.addEventListener('click', () => {
      if (!armed) {
        armed = true; b.classList.add('confirm'); b.textContent = 'Zeker weten?';
        timer = setTimeout(() => { armed = false; b.classList.remove('confirm'); b.textContent = label; }, 3000);
        return;
      }
      clearTimeout(timer); onConfirm();
    });
    return b;
  }

  /* Tekstveld met concept in localStorage, zodat een half getypte notitie een herlaad overleeft. */
  function notesEditor({ key, value, title, placeholder, onSave }) {
    const sec = h('section', { class: 'sec' }, h('h3', null, title));
    if (!canWrite()) {
      sec.append(value ? h('p', { class: 'notes-view', text: value }) : h('p', { class: 'hint', text: 'Nog geen notities.' }));
      return sec;
    }
    const draftKey = KEY.draft + key;
    const draft = store.get(draftKey);
    const ta = h('textarea', { 'aria-label': title, placeholder, 'data-keep': 'ta-' + key });
    ta.value = draft != null ? draft : value;
    const dirtyNow = () => ta.value !== value;
    const info = h('span', { class: 'hint', text: dirtyNow() ? 'Niet opgeslagen wijziging' : '' });
    const btn = h('button', { type: 'button', class: 'primary', text: 'Opslaan', disabled: !dirtyNow() });
    ta.addEventListener('input', () => {
      const dirty = dirtyNow();
      if (dirty) store.set(draftKey, ta.value); else store.del(draftKey);
      btn.disabled = !dirty;
      info.textContent = dirty ? 'Niet opgeslagen wijziging' : '';
    });
    btn.addEventListener('click', async () => {
      const text = ta.value;
      btn.disabled = true;
      store.set(draftKey, text);
      const ok = await onSave(text);
      if (ok) store.del(draftKey); else btn.disabled = false;
    });
    sec.append(ta, h('div', { class: 'btnrow' }, info, h('span', { class: 'grow' }), btn));
    return sec;
  }

  function sleepInfo(d) {
    if (!d.sleeps) return { label: 'Vertrekdag, geen overnachting', ok: true };
    const e = peek(d.stop.id);
    const booked = e.campings.find((c) => c.status === 'geboekt');
    if (booked) return { label: booked.name, ok: true, camp: booked, status: 'geboekt' };
    if (d.stop.sleep) return { label: d.stop.sleep, ok: true };
    const fav = e.campings.find((c) => c.status === 'favoriet');
    if (fav) return { label: `${fav.name} (nog boeken)`, ok: false, camp: fav, status: 'favoriet' };
    return { label: e.campings.length ? `Nog kiezen uit ${plural(e.campings.length, 'camping', 'campings')}` : 'Nog geen slaapplek', ok: false };
  }

  /* ---------- dagen ---------- */
  function buildDays() {
    const stops = state.stops;
    const first = stops[0].from, last = stops[stops.length - 1].to;
    const days = [];
    for (let d = first; d <= last; d = addDays(d, 1)) {
      const stop = stops.find((s) => s.from <= d && d < s.to) || stops[stops.length - 1];
      const i = stops.indexOf(stop);
      const arrive = stop.from === d;
      days.push({
        date: d, n: days.length + 1, stop, island: stop.island, key: `${stop.id}@${diffDays(stop.from, d)}`,
        prev: arrive && i > 0 ? stops[i - 1] : null,
        arrive, sleeps: d < stop.to,
        ferry: state.route.ferry && state.route.ferry.date === d ? state.route.ferry : null,
      });
    }
    state.days = days;
    state.dayByDate = Object.fromEntries(days.map((d) => [d.date, d]));
    state.dayByKey = Object.fromEntries(days.map((d) => [d.key, d]));
  }

  const dayTitle = (d) => (d.prev ? `${d.prev.name} → ${d.stop.name}` : d.sleeps ? d.stop.name : `Vertrek uit ${d.stop.name}`);

  /* Planning van een dag, verrijkt met de activiteit uit route.json als die eraan hangt. */
  function planItems(d) {
    const acts = {};
    state.stops.forEach((s) => s.activities.forEach((a) => { acts[a.id] = a; }));
    return peekDay(d).items.map((it) => ({ ...it, act: it.ref ? acts[it.ref] : null }));
  }

  function tripStatus() {
    const t = todayNZ();
    const first = state.days[0].date, last = state.days[state.days.length - 1].date;
    if (t < first) return { phase: 'voor', until: diffDays(t, first) };
    if (t > last) return { phase: 'na' };
    return { phase: 'tijdens', day: state.dayByDate[t] };
  }

  function renderProgress() {
    const ts = tripStatus();
    const total = state.days.length;
    const n = ts.phase === 'tijdens' ? ts.day.n : ts.phase === 'na' ? total : 0;
    $('#tripBar').style.width = (n / total * 100).toFixed(1) + '%';
    $('#tripLabel').textContent = ts.phase === 'voor' ? `Nog ${plural(ts.until, 'dag', 'dagen')}` : ts.phase === 'tijdens' ? `Dag ${n} van ${total}` : 'Reis voltooid';
  }

  function goToday() {
    const ts = tripStatus();
    if (ts.phase === 'tijdens') { go({ type: 'day', id: ts.day.date }); return; }
    if (ts.phase === 'voor') toast(`Nog ${plural(ts.until, 'dag', 'dagen')} tot vertrek. Dit is de eerste dag.`, false, { ms: 4000 });
    else toast('De reis is voorbij. Dit is de laatste dag.');
    go({ type: 'day', id: ts.phase === 'voor' ? state.days[0].date : state.days[state.days.length - 1].date });
  }

  function dayRow(d) {
    const t = todayNZ();
    const items = peekDay(d).items;
    const done = items.filter((i) => i.done).length;
    const vids = peek(d.stop.id).links.filter((l) => linkDate(l) === d.date).length;
    const ideas = d.arrive ? suggFor(d.stop.id).filter((x) => x.status === 'nieuw').length : 0;
    const sl = sleepInfo(d);
    const chips = [];
    if (items.length) chips.push(h('span', { class: 'chip has' + (done === items.length ? ' fav' : ''), text: `${done}/${items.length}` }));
    if (vids) chips.push(h('span', { class: 'chip has', text: `${vids} ▶` }));
    if (d.sleeps && !sl.ok) chips.push(h('span', { class: 'chip warn', text: 'slaapplek?' }));
    if (d.ferry) chips.push(h('span', { class: 'chip has', text: 'ferry' }));
    if (ideas) chips.push(h('span', { class: 'chip idea', text: `${ideas} ideeën` }));
    const cls = 'stop-btn day' + (d.date === t ? ' today' : '') + (d.date < t ? ' past' : '') + (d.prev ? ' travel' : '');
    return h('li', { class: d.island === 'noord' ? 'n' : '' }, h('button', { type: 'button', class: cls, onclick: () => go({ type: 'day', id: d.date }) },
      h('span', { class: 'dnum' + (d.island === 'noord' ? ' n' : '') }, ...((p) => [h('span', { text: p[0] }), h('b', { text: p[1] }), h('span', { text: p[2] })])(fmtDate(d.date).split(' '))),
      h('span', { style: 'min-width:0' },
        heroOf(d.stop.id) ? h('span', { class: 'rowthumb', 'aria-hidden': 'true' }, photoImg(heroOf(d.stop.id), 120, { width: '46', height: '46', alt: '' })) : null,
        h('span', { class: 'stop-name', text: dayTitle(d) }),
        h('span', { class: 'stop-date', text: `Dag ${d.n}${d.date === t ? ' · vandaag' : ''}${d.arrive && d.prev ? ' · reisdag' : ''}` })),
      h('span', { class: 'chips' }, chips)));
  }

  function renderDayList(p) {
    const vis = visibleDays();
    const ts = tripStatus();
    const isl = state.route.islands[state.island];
    p.append(h('div', { class: 'list-head' },
      h('div', null,
        h('h2', { text: isl ? `Dagen op het ${isl.name}` : 'Alle dagen' }),
        h('div', { class: 'maori', text: ts.phase === 'voor' ? `Nog ${plural(ts.until, 'dag', 'dagen')} tot vertrek` : ts.phase === 'tijdens' ? `Vandaag is dag ${ts.day.n}` : 'De reis is voorbij' })),
      h('span', { class: 'meta', text: plural(vis.length, 'dag', 'dagen') })));
    if (ts.phase === 'tijdens') {
      p.append(h('div', { class: 'today-card' },
        h('button', { type: 'button', class: 'primary wide', onclick: () => go({ type: 'day', id: ts.day.date }) },
          `Vandaag: ${dayTitle(ts.day)}`)));
    }
    p.append(h('ul', { class: 'stops timeline' }, vis.map(dayRow)));
    const todayEl = p.querySelector('.today');
    if (todayEl && !restoringScroll) requestAnimationFrame(() => todayEl.scrollIntoView({ block: 'center' }));
  }
  let restoringScroll = false;

  function planList(d) {
    const items = planItems(d);
    const write = canWrite();
    const ul = h('ol', { class: 'plan' });
    items.forEach((it, i) => {
      const cb = h('input', { type: 'checkbox', 'aria-label': `${it.text} gedaan`, checked: Boolean(it.done), disabled: !write });
      cb.addEventListener('change', () => save((doc) => {
        const x = dayEntry(doc, d).items.find((k) => k.id === it.id); if (x) x.done = cb.checked;
      }, { ok: cb.checked ? 'Afgevinkt' : 'Weer open' }));
      const move = (dir) => save((doc) => {
        const arr = dayEntry(doc, d).items;
        const a = arr.findIndex((k) => k.id === it.id), b = a + dir;
        if (a < 0 || b < 0 || b >= arr.length) return;
        [arr[a], arr[b]] = [arr[b], arr[a]];
      }, { ok: 'Volgorde opgeslagen' });
      ul.append(h('li', { class: it.done ? 'done' : '' },
        h('label', { class: 'plan-check' }, cb),
        h('div', { class: 'plan-main' },
          h('span', { class: 'plan-text' }, it.time ? h('span', { class: 'plan-time', text: it.time }) : null, it.text),
          it.act?.tip ? h('span', { class: 'plan-tip', text: it.act.tip }) : null,
          it.sugg ? h('span', { class: 'plan-tip idea-src' }, h('span', { class: 'idea-dot', 'aria-hidden': 'true' }), suggById(it.sugg)?.description || 'Uit de ideeën') : null,
          it.act ? h('span', { class: 'plan-links' },
            h('button', { type: 'button', class: 'linkbtn', text: 'Op kaart', onclick: () => map.flyTo([it.act.lat, it.act.lng], 13) }),
            h('a', { class: 'linkbtn', href: gmapsDir(it.act), target: '_blank', rel: 'noopener', text: 'Route' })) : null),
        write ? h('div', { class: 'plan-ctl' },
          h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': 'Omhoog', disabled: i === 0, onclick: () => move(-1), text: '↑' }),
          h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': 'Omlaag', disabled: i === items.length - 1, onclick: () => move(1), text: '↓' }),
          confirmButton('×', () => save((doc) => {
            const e = dayEntry(doc, d); e.items = e.items.filter((k) => k.id !== it.id);
          }, { ok: 'Verwijderd' }))) : null));
    });
    return { ul, count: items.length, done: items.filter((x) => x.done).length };
  }

  function addPlanForm(d) {
    const text = h('input', { type: 'text', placeholder: 'Iets toevoegen, bijv. tanken in Te Anau', 'aria-label': 'Nieuw onderdeel', 'data-keep': 'plan-' + d.date, enterkeyhint: 'done' });
    const time = h('input', { type: 'time', 'aria-label': 'Tijd (optioneel)', 'data-keep': 'time-' + d.date });
    const btn = h('button', { type: 'submit', class: 'primary', text: 'Toevoegen' });
    return h('form', { class: 'addrow', onsubmit: async (ev) => {
      ev.preventDefault();
      const t = text.value.trim();
      if (!t) { text.focus(); return; }
      const item = { id: uid('d'), text: t, done: false };
      if (time.value) item.time = time.value;
      btn.disabled = true;
      const oldTime = time.value;
      text.value = ''; time.value = ''; // leeg vóór het opnieuw tekenen, anders komt de oude tekst terug
      const ok = await save((doc) => {
        const e = dayEntry(doc, d); if (!e.items.some((k) => k.id === item.id)) e.items.push(item);
      }, { optimistic: false, ok: 'Toegevoegd' });
      btn.disabled = false;
      if (!ok) { text.value = t; time.value = oldTime; }
      else setTimeout(() => $('#panelBody input[data-keep="plan-' + d.date + '"]')?.focus(), 0);
    } }, text, time, btn);
  }

  function ideaPool(d) {
    const planned = plannedRefs();
    const groups = [];
    if (d.prev) groups.push({ stop: d.prev, label: `Onderweg / ${d.prev.name}` });
    groups.push({ stop: d.stop, label: d.stop.name });
    const out = [];
    for (const g of groups) {
      const free = g.stop.activities.filter((a) => !planned.has(a.id));
      const elsewhere = g.stop.activities.filter((a) => planned.has(a.id) && planned.get(a.id) !== d.date);
      if (!free.length && !elsewhere.length) continue;
      const addActs = (acts) => save((doc) => {
        const e = dayEntry(doc, d);
        acts.forEach((a) => { if (!e.items.some((k) => k.ref === a.id)) e.items.push({ id: uid('d'), ref: a.id, text: a.name, done: false }); });
      }, { ok: acts.length > 1 ? 'Ingepland' : `${acts[0].name} ingepland` });
      out.push(h('div', { class: 'pool' },
        h('p', { class: 'pool-title' }, h('span', { text: `Uit de route: ${g.label}` }),
          canWrite() && free.length > 1 ? h('button', { type: 'button', class: 'linkbtn', text: 'Alles inplannen', onclick: () => addActs(free) }) : null),
        h('div', { class: 'pool-items' },
          free.map((a) => h('button', { type: 'button', class: 'poolbtn', disabled: !canWrite(), title: a.tip || '', onclick: () => addActs([a]) },
            canWrite() ? h('b', { text: '+ ' }) : null, a.name)),
          elsewhere.map((a) => h('button', { type: 'button', class: 'poolbtn elsewhere', onclick: () => go({ type: 'day', id: planned.get(a.id) }) },
            `${a.name} · ${fmtDate(planned.get(a.id))}`)))));
    }
    return out;
  }

  function renderDayDetail(p) {
    const d = state.dayByDate[state.sel.id];
    const s = d.stop;
    const i = state.days.indexOf(d);
    const prevD = state.days[i - 1], nextD = state.days[i + 1];
    const isToday = d.date === todayNZ();
    const sl = sleepInfo(d);
    const e = peek(s.id);
    const dayVids = e.links.filter((l) => linkDate(l) === d.date);
    const stopVids = e.links.filter((l) => !linkDate(l));
    const plan = planList(d);

    const facts = [];
    if (d.arrive && s.arrive) facts.push(h('span', { class: 'fact', text: s.arrive }));
    if (d.prev) {
      facts.push(h('span', { class: 'fact', text: `± ${km(d.prev, s)} km hemelsbreed` }));
      facts.push(h('a', { class: 'fact link', href: gmapsDir(s, d.prev), target: '_blank', rel: 'noopener', text: 'Route in Google Maps' }));
    }
    if (d.ferry) facts.push(h('span', { class: 'fact ferry', text: `Ferry: ${d.ferry.name}. ${d.ferry.info}` }));

    const det = h('div', { class: 'detail' },
      h('div', { class: 'dnav' },
        h('button', { type: 'button', class: 'iconbtn', onclick: () => go(null, 'days'), text: '‹ Alle dagen' }),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Vorige dag', disabled: !prevD, onclick: () => prevD && go({ type: 'day', id: prevD.date }), text: '‹' }),
        h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Volgende dag', disabled: !nextD, onclick: () => nextD && go({ type: 'day', id: nextD.date }), text: '›' })),
      h('div', { class: 'dhead' },
        h('span', { class: 'eyebrow' }, `Dag ${d.n} van ${state.days.length} · ${state.route.islands[d.island].name}`, isToday ? h('span', { class: 'today-badge', text: 'Vandaag' }) : null),
        h('h2', { text: fmtLong(d.date) }),
        h('p', { class: 'dsub', text: dayTitle(d) }),
        facts.length ? h('div', { class: 'facts' }, facts) : null,
        h('div', { class: 'sleep-line' + (sl.ok ? ' ok' : '') },
          h('span', { class: 'sleep-label', text: d.sleeps ? 'Slapen' : 'Vertrek' }),
          h('span', { class: 'sleep-name', text: sl.label }),
          sl.camp && typeof sl.camp.lat === 'number' ? h('a', { class: 'linkbtn', href: gmapsDir(sl.camp), target: '_blank', rel: 'noopener', text: 'Route' }) : null,
          d.sleeps ? h('button', { type: 'button', class: 'linkbtn', text: 'Campings', onclick: () => go({ type: 'stop', id: s.id }, null, '#sec-camp') }) : null)),
      d.arrive ? placeSection(s, { compact: true }) : null,
      h('section', { class: 'sec' },
        h('h3', null, h('span', { text: 'Planning' }), h('span', { text: plan.count ? `${plan.done}/${plan.count} gedaan` : '' })),
        plan.count ? plan.ul : h('p', { class: 'hint', text: 'Nog niets ingepland. Kies hieronder uit de route of de ideeën, of voeg zelf iets toe.' }),
        canWrite() ? addPlanForm(d) : null,
        ideaPool(d)),
      ideasSection(s, { day: d }),
      h('section', { class: 'sec' },
        h('h3', null, h('span', { text: "Reels en video's" }), h('span', { text: dayVids.length + stopVids.length || '' })),
        dayVids.map((l) => mediaCard(s.id, l)),
        stopVids.length ? h('p', { class: 'pool-title', text: `Ook bij ${s.name}` }) : null,
        stopVids.map((l) => mediaCard(s.id, l)),
        !dayVids.length && !stopVids.length ? h('p', { class: 'hint', text: 'Nog geen reels voor deze dag.' }) : null,
        canWrite() ? h('button', { type: 'button', class: 'ghost', text: '+ Reel of link voor deze dag', onclick: () => openReel('', 'day:' + d.date) }) : null),
      notesEditor({
        key: 'day-' + d.date, value: peekDay(d).note, title: 'Notities voor deze dag',
        placeholder: 'Boodschappen, tijden, reserveringsnummers…',
        onSave: (text) => save((doc) => { dayEntry(doc, d).note = text; }, { optimistic: false, ok: 'Notitie opgeslagen' }),
      }),
      h('button', { type: 'button', class: 'ghost', text: `Alles over ${s.name} ›`, onclick: () => go({ type: 'stop', id: s.id }) }));
    p.append(det);
  }

  /* ---------- over deze plek (places.json) ---------- */
  const placeOf = (stopId) => (isObj(state.places[stopId]) ? state.places[stopId] : null);
  const strOk = (v) => typeof v === 'string' && v.trim() !== '';
  const lvList = (arr) => (Array.isArray(arr) ? arr.filter((x) => isObj(x) && (strOk(x.label) || strOk(x.value))) : []);
  const strList = (arr) => (Array.isArray(arr) ? arr.filter(strOk) : []);
  const photosOf = (p) => (p && Array.isArray(p.photos) ? p.photos.filter((x) => isObj(x) && /^https:\/\//i.test(x.url || '')) : []);
  const heroOf = (stopId) => photosOf(placeOf(stopId))[0] || null;
  const openDetails = new Set();

  /* Wikimedia levert verkleinde versies; dat scheelt veel data op een telefoon. Andere hosts: origineel. */
  function sized(url, w) {
    try {
      const u = new URL(url);
      if (u.hostname !== 'upload.wikimedia.org' && u.hostname !== 'thumb.wikimedia.org') return url;
      const thumb = u.pathname.match(/^(\/wikipedia\/[^/]+)\/thumb\/(.+?)\/(\d+)px-([^/]+)$/);
      if (thumb) return `${u.origin}${thumb[1]}/thumb/${thumb[2]}/${w}px-${thumb[4]}`;
      const orig = u.pathname.match(/^(\/wikipedia\/[^/]+)\/([0-9a-f]\/[0-9a-f]{2}\/([^/]+\.(?:jpe?g|png|webp|gif)))$/i);
      if (orig) return `${u.origin}${orig[1]}/thumb/${orig[2]}/${w}px-${orig[3]}`;
    } catch { /* geen geldige url */ }
    return url;
  }
  function photoImg(ph, w, attrs = {}) {
    const img = h('img', { src: sized(ph.url, w), alt: ph.caption || '', loading: 'lazy', decoding: 'async', ...attrs });
    // Lukt de verkleinde versie niet (bijv. kleiner origineel), dan het origineel; lukt dat ook niet, verbergen.
    img.addEventListener('error', () => {
      if (img.dataset.fallback) { img.closest('.ph-slide, .rowthumb, .num.photo')?.classList.add('ph-broken'); return; }
      img.dataset.fallback = '1'; img.src = ph.url;
    });
    return img;
  }

  function persistentDetails(key, summary, body, open = false) {
    const d = h('details', { class: 'pl-more', open: openDetails.has(key) || (open && !openDetails.has('!' + key)) },
      h('summary', null, summary), body);
    d.addEventListener('toggle', () => {
      if (d.open) { openDetails.add(key); openDetails.delete('!' + key); } else { openDetails.delete(key); openDetails.add('!' + key); }
    });
    return d;
  }

  function gallery(photos) {
    const track = h('div', { class: 'ph-track', tabindex: '0', 'aria-label': 'Foto\'s, veeg voor meer' });
    const count = photos.length > 1 ? h('span', { class: 'ph-count', text: `1/${photos.length}` }) : null;
    photos.slice(0, 8).forEach((ph, i) => {
      const credit = [];
      if (strOk(ph.credit)) credit.push(ph.credit);
      if (strOk(ph.license)) credit.push(ph.license);
      const page = /^https:\/\//i.test(ph.page || '') ? ph.page : null;
      track.append(h('figure', { class: 'ph-slide' },
        photoImg(ph, 960, { width: '960', height: '640', fetchpriority: i === 0 ? 'high' : null }),
        h('figcaption', null,
          strOk(ph.caption) ? h('span', { class: 'ph-cap', text: ph.caption }) : null,
          credit.length ? (page ? h('a', { class: 'ph-credit', href: page, target: '_blank', rel: 'noopener', text: '© ' + credit.join(' · ') })
            : h('span', { class: 'ph-credit', text: '© ' + credit.join(' · ') })) : null)));
    });
    if (count) {
      // Teller telt alleen foto's die echt laden; een kapotte foto wordt verborgen.
      const upd = () => {
        const n = track.querySelectorAll('.ph-slide:not(.ph-broken)').length;
        const i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
        count.hidden = n < 2;
        count.textContent = `${Math.min(i + 1, n)}/${n}`;
      };
      track.addEventListener('scroll', upd, { passive: true });
      track.addEventListener('error', () => setTimeout(upd, 0), true);
    }
    return h('div', { class: 'ph-gallery' }, track, count);
  }

  function lvGrid(items, cls) {
    return h('dl', { class: cls }, items.map((x) => h('div', null, h('dt', { text: x.label || '' }), h('dd', { text: x.value || '' }))));
  }

  function weatherCard(wm) {
    if (!isObj(wm)) return null;
    const tiles = [['day', 'Overdag'], ['night', 'Nacht'], ['rain', 'Regen'], ['sunset', 'Zonsondergang']].filter(([k]) => strOk(wm[k]));
    if (!tiles.length && !strOk(wm.note)) return null;
    return h('div', { class: 'pl-weather' },
      h('p', { class: 'pl-h', text: 'Weer in maart' }),
      tiles.length ? h('div', { class: 'wx' }, tiles.map(([k, l]) => h('div', { class: 'wx-' + k }, h('span', { text: l }), h('b', { text: wm[k] })))) : null,
      strOk(wm.note) ? h('p', { class: 'pl-note', text: wm.note }) : null);
  }

  /* compact: op een dagpagina alleen foto, kop en intro; de rest achter "Meer over …". */
  function placeSection(stop, { compact = false } = {}) {
    const p = placeOf(stop.id);
    if (!p) return null;
    const photos = photosOf(p);
    const facts = lvList(p.facts), practical = lvList(p.practical), tips = strList(p.local_tips), food = strList(p.food);
    const sources = Array.isArray(p.sources) ? p.sources.filter((x) => isObj(x) && /^https:\/\//i.test(x.url || '')) : [];
    const wx = weatherCard(p.weather_march);
    const hasText = strOk(p.tagline) || strOk(p.intro) || strOk(p.maori_name);
    if (!photos.length && !hasText && !facts.length && !practical.length && !wx && !tips.length && !food.length && !strOk(p.history)) return null;

    const key = stop.id + (compact ? '|d' : '');
    const extra = [
      strOk(p.history) ? persistentDetails(key + '|hist', 'Geschiedenis', h('div', { class: 'pl-history' }, p.history.split(/\n{2,}/).map((t) => h('p', { text: t })))) : null,
      facts.length ? lvGrid(facts, 'pl-facts') : null,
      wx,
      practical.length ? h('div', { class: 'pl-block' }, h('p', { class: 'pl-h', text: 'Praktisch voor de camper' }), lvGrid(practical, 'pl-practical')) : null,
      tips.length ? h('div', { class: 'pl-block' }, h('p', { class: 'pl-h', text: 'Tips van locals' }), h('ul', { class: 'pl-list' }, tips.map((t) => h('li', { text: t })))) : null,
      food.length ? h('div', { class: 'pl-block' }, h('p', { class: 'pl-h', text: 'Eten en drinken' }), h('ul', { class: 'pl-list food' }, food.map((t) => h('li', { text: t })))) : null,
      sources.length ? h('p', { class: 'pl-sources' }, 'Bronnen: ', sources.slice(0, 12).flatMap((src, i) => [i ? ' · ' : '', h('a', { href: src.url, target: '_blank', rel: 'noopener', text: src.title || host(src.url) })])) : null,
    ].filter(Boolean);

    return h('section', { class: 'place' + (photos.length ? ' has-photo' : '') },
      photos.length ? gallery(photos) : null,
      h('div', { class: 'pl-body' },
        h('p', { class: 'pl-eyebrow', text: 'Over deze plek' }),
        strOk(p.tagline) ? h('h3', { class: 'pl-tagline', text: p.tagline }) : null,
        strOk(p.maori_name) ? h('p', { class: 'pl-maori' }, h('b', { text: p.maori_name }), strOk(p.maori_meaning) ? h('span', { text: ' · ' + p.maori_meaning }) : null) : null,
        strOk(p.intro) ? h('p', { class: 'pl-intro', text: p.intro }) : null,
        extra.length ? (compact ? persistentDetails(key + '|more', `Meer over ${stop.name}`, h('div', { class: 'pl-extra' }, extra)) : h('div', { class: 'pl-extra' }, extra)) : null));
  }

  /* ---------- ideeën van het web (suggestions.json) ---------- */
  const suggFor = (stopId) => (Array.isArray(state.sugg[stopId]) ? state.sugg[stopId].filter((x) => isObj(x) && x.id && x.title) : []);
  const suggById = (ref) => (ref ? suggFor(ref.stop).find((x) => x.id === ref.id) : null);
  const SUGG_ORDER = { bewaard: 0, nieuw: 1, verborgen: 2 };
  const expandedIdeas = new Set();

  function plannedSugg() {
    const out = new Map();
    const all = isObj(state.notes[DAYS_KEY]) ? state.notes[DAYS_KEY] : {};
    for (const [date, e] of Object.entries(all)) {
      const dt = keyDate(date);
      if (dt && Array.isArray(e?.items)) e.items.forEach((it) => { if (it.sugg) out.set(it.sugg.stop + '|' + it.sugg.id, dt); });
    }
    return out;
  }

  function setSuggStatus(stopId, id, status, ok) {
    return save((doc) => {
      const it = Array.isArray(doc[stopId]) ? doc[stopId].find((x) => x.id === id) : null;
      if (it) it.status = status;
    }, { doc: 'suggestions', ok });
  }

  function planIdea(stopId, it, date) {
    save((doc) => {
      const e = dayEntry(doc, state.dayByDate[date]);
      if (!e.items.some((k) => k.sugg && k.sugg.stop === stopId && k.sugg.id === it.id)) {
        e.items.push({ id: uid('d'), text: it.title, sugg: { stop: stopId, id: it.id }, done: false });
      }
    }, { ok: `Ingepland op ${fmtDate(date)}` });
    if (it.status !== 'bewaard') setSuggStatus(stopId, it.id, 'bewaard', '');
  }

  function keepIdea(stopId, it) {
    if (it.status === 'bewaard') { setSuggStatus(stopId, it.id, 'nieuw', 'Niet meer bewaard'); return; }
    setSuggStatus(stopId, it.id, 'bewaard', 'Bewaard');
    // Een camping-idee komt meteen bij de campings van de stop, als idee.
    if (it.type === 'camp') {
      const link = (it.links || []).find((l) => safeUrl(l.url));
      save((doc) => {
        const e = entry(doc, stopId);
        if (!e.campings.some((c) => c.name.toLowerCase() === it.title.toLowerCase())) {
          e.campings.push({ id: uid('c'), name: it.title, url: link ? link.url : '', note: it.description || '', status: 'idee', added: localDate(), by: 'idee' });
        }
      }, { ok: '' });
    }
  }

  function ideaLinks(it) {
    const wrap = h('div', { class: 'idea-links' });
    const embeds = [];
    (it.links || []).forEach((l, i) => {
      const url = safeUrl(l.url);
      if (!url) return;
      const m = parseMedia(url);
      const kind = LINK_KIND[l.kind] ? l.kind : (m && KIND_LABEL[m.kind] ? m.kind : 'other');
      const label = LINK_KIND[kind];
      const key = it.id + '|' + i;
      const text = l.title ? `${label}: ${l.title}` : `${label} · ${host(url)}`;
      if (canEmbedMedia(m)) {
        const open = state.openMedia.has(key);
        wrap.append(h('button', { type: 'button', class: 'lchip ' + kind + (open ? ' on' : ''), 'aria-expanded': String(open), onclick: () => { if (open) state.openMedia.delete(key); else state.openMedia.add(key); rerender(); } },
          h('span', { class: 'lchip-ic', 'aria-hidden': 'true', text: '▶' }), h('span', { class: 'lchip-t', text })));
        if (open) {
          embeds.push(h('div', { class: 'idea-embed' }, mediaEmbed(m),
            h('a', { class: 'small', href: m.url, target: '_blank', rel: 'noopener', text: `Open in ${KIND_LABEL[m.kind]}` })));
        }
      } else {
        wrap.append(h('a', { class: 'lchip ' + kind, href: url, target: '_blank', rel: 'noopener' },
          h('span', { class: 'lchip-ic', 'aria-hidden': 'true', text: '↗' }), h('span', { class: 'lchip-t', text })));
      }
    });
    return wrap.childElementCount ? [wrap, ...embeds] : [];
  }

  function ideaCard(stop, it, { day, planned }) {
    const status = SUGG_ORDER[it.status] !== undefined ? it.status : 'nieuw';
    const plannedOn = planned.get(stop.id + '|' + it.id);
    const type = SUGG_TYPE[it.type] ? it.type : 'tip';
    const card = h('article', { class: `idea ${status} ty-${type}` },
      h('div', { class: 'idea-top' },
        h('span', { class: 'idea-type', text: SUGG_TYPE[type] }),
        status === 'bewaard' ? h('span', { class: 'idea-flag', text: 'Bewaard' }) : null,
        plannedOn ? h('button', { type: 'button', class: 'idea-flag plan', onclick: () => go({ type: 'day', id: plannedOn }), text: `Gepland ${fmtDate(plannedOn)}` }) : null),
      h('h4', { class: 'idea-title', text: it.title }),
      it.description ? h('p', { class: 'idea-desc', text: it.description }) : null,
      it.why ? h('p', { class: 'idea-why' }, h('b', { text: 'Waarom: ' }), it.why) : null,
      (it.source_count || (it.tags && it.tags.length)) ? h('div', { class: 'idea-meta' },
        it.source_count ? h('span', { text: `Genoemd door ${plural(it.source_count, 'bron', 'bronnen')}` }) : null,
        (it.tags || []).slice(0, 5).map((t) => h('span', { class: 'idea-tag', text: '#' + t }))) : null,
      ideaLinks(it));
    if (canWrite()) {
      const acts = h('div', { class: 'idea-actions' });
      if (status === 'verborgen') {
        acts.append(h('button', { type: 'button', class: 'small', text: 'Terugzetten', onclick: () => setSuggStatus(stop.id, it.id, 'nieuw', 'Teruggezet') }));
      } else {
        if (day) {
          acts.append(h('button', { type: 'button', class: 'small primary-s', disabled: plannedOn === day.date, text: plannedOn === day.date ? 'In planning' : '+ Planning', onclick: () => planIdea(stop.id, it, day.date) }));
        } else {
          const days = state.days.filter((d) => d.stop === stop);
          const sel = h('select', { class: 'small', 'aria-label': `Plan ${it.title} op een dag` },
            h('option', { value: '', text: plannedOn ? `Gepland ${fmtDate(plannedOn)}` : '+ Plan op dag…' }),
            days.map((d) => h('option', { value: d.date, text: `${fmtDate(d.date)} · dag ${d.n}` })));
          sel.addEventListener('change', () => { if (sel.value) planIdea(stop.id, it, sel.value); });
          acts.append(sel);
        }
        acts.append(h('button', { type: 'button', class: 'small' + (status === 'bewaard' ? ' on' : ''), 'aria-pressed': String(status === 'bewaard'), text: status === 'bewaard' ? '★ Bewaard' : '☆ Bewaar', onclick: () => keepIdea(stop.id, it) }));
        acts.append(h('button', { type: 'button', class: 'small ghosty', text: 'Verberg', onclick: () => setSuggStatus(stop.id, it.id, 'verborgen', 'Verborgen') }));
      }
      card.append(acts);
    }
    return card;
  }

  function ideasSection(stop, { day } = {}) {
    const all = suggFor(stop.id);
    if (!all.length) return null;
    const planned = plannedSugg();
    const showHidden = state.showHidden.has(stop.id);
    const hidden = all.filter((x) => x.status === 'verborgen');
    const vis = all.filter((x) => showHidden || x.status !== 'verborgen')
      .sort((a, b) => (SUGG_ORDER[a.status] ?? 1) - (SUGG_ORDER[b.status] ?? 1));
    const key = stop.id + (day ? '|' + day.date : '');
    const LIMIT = 4;
    const expanded = expandedIdeas.has(key);
    const shown = expanded ? vis : vis.slice(0, LIMIT);
    return h('section', { class: 'sec ideas' },
      h('div', { class: 'ideas-head' },
        h('div', null,
          h('h3', null, h('span', { text: 'Ideeën' })),
          h('p', { class: 'ideas-sub', text: `Gevonden op blogs, Reddit en reissites voor ${stop.name}` })),
        h('span', { class: 'ideas-count', text: String(all.length - hidden.length) })),
      shown.length ? h('div', { class: 'idea-list' }, shown.map((it) => ideaCard(stop, it, { day, planned }))) : h('p', { class: 'hint', text: 'Alle ideeën zijn verborgen.' }),
      h('div', { class: 'btnrow' },
        vis.length > LIMIT ? h('button', { type: 'button', class: 'ghost', text: expanded ? 'Minder tonen' : `Toon alle ${vis.length} ideeën`, onclick: () => { if (expanded) expandedIdeas.delete(key); else expandedIdeas.add(key); rerender(); } }) : null,
        h('span', { class: 'grow' }),
        hidden.length ? h('button', { type: 'button', class: 'linkbtn', text: showHidden ? 'Verborgen ideeën verbergen' : `${hidden.length} verborgen tonen`, onclick: () => { if (showHidden) state.showHidden.delete(stop.id); else state.showHidden.add(stop.id); rerender(); } }) : null));
  }

  /* ---------- stops ---------- */
  function counts(id) {
    const e = peek(id);
    const vids = e.links.filter(isVideo).length;
    return {
      vids, camps: e.campings.length,
      booked: e.campings.find((c) => c.status === 'geboekt'),
      notes: e.notes.trim().length > 0,
    };
  }

  function stopRow(s) {
    const c = counts(s.id);
    const chips = [];
    if (c.booked) chips.push(h('span', { class: 'chip fav', text: 'geboekt' }));
    if (c.camps) chips.push(h('span', { class: 'chip has', text: plural(c.camps, 'camping', 'campings') }));
    if (c.vids) chips.push(h('span', { class: 'chip has', text: `${c.vids} ▶` }));
    if (c.notes) chips.push(h('span', { class: 'chip has', text: 'notitie' }));
    const ni = suggFor(s.id).filter((x) => x.status === 'nieuw').length;
    if (ni) chips.push(h('span', { class: 'chip idea', text: plural(ni, 'idee', 'ideeën') }));
    return h('li', null, h('button', { type: 'button', class: 'stop-btn', onclick: () => go({ type: 'stop', id: s.id }) },
      (() => {
        const ph = heroOf(s.id);
        if (!ph) return h('span', { class: 'num' + (s.island === 'noord' ? ' n' : ''), text: s.seq });
        return h('span', { class: 'num photo' + (s.island === 'noord' ? ' n' : '') }, photoImg(ph, 120, { width: '44', height: '44' }), h('b', { text: s.seq }));
      })(),
      h('span', { style: 'min-width:0' },
        h('span', { class: 'stop-name', text: s.name }),
        h('span', { class: 'stop-date', text: `${range(s)} · ${nightsLabel(s.nights)}` })),
      h('span', { class: 'chips' }, chips)));
  }

  function renderStopList(p) {
    const vis = visibleStops();
    const isl = state.route.islands[state.island];
    const nights = vis.reduce((a, s) => a + s.nights, 0);
    p.append(h('div', { class: 'list-head' },
      h('div', null,
        h('h2', { text: isl ? isl.name : 'Hele route' }),
        h('div', { class: 'maori', text: isl ? isl.maori : 'Zuidereiland, ferry en Noordereiland' })),
      h('span', { class: 'meta', text: `${vis.length} stops · ${nights} nachten` })));
    const f = state.route.ferry;
    const ferryRow = () => (f ? h('div', { class: 'ferry-row' }, h('b', { text: `Ferry ${fmtDate(f.date)}` }), h('span', { text: `${f.name}. ${f.info}` })) : null);
    const groups = state.island === 'alles' ? ['zuid', 'noord'] : [state.island];
    groups.forEach((g) => {
      if (state.island === 'alles') p.append(h('p', { class: 'group-title', text: state.route.islands[g].name }));
      if (g === 'noord' && state.island === 'noord') p.append(ferryRow());
      p.append(h('ul', { class: 'stops' }, vis.filter((s) => s.island === g).map(stopRow)));
      if (g === 'zuid') p.append(ferryRow());
    });
  }

  function campingCard(stopId, c) {
    const url = safeUrl(c.url);
    const status = STATUS[c.status] ? c.status : 'idee';
    const card = h('div', { class: 'card' + (status === 'favoriet' ? ' fav' : status === 'geboekt' ? ' booked' : '') },
      h('div', { class: 'card-top' },
        h('span', { class: 'card-title', text: c.name }),
        h('span', { class: 'chips' },
          c.by === 'voorstel' ? h('span', { class: 'tag voorstel', text: 'voorstel' }) : null,
          h('span', { class: 'tag ' + status, text: STATUS[status] }))),
      c.note ? h('p', { class: 'card-note', text: c.note }) : null);
    const actions = h('div', { class: 'card-actions' });
    if (url) actions.append(h('a', { class: 'small', href: url, target: '_blank', rel: 'noopener', text: host(url) }));
    if (typeof c.lat === 'number') {
      actions.append(h('button', { type: 'button', class: 'small', text: 'Op kaart', onclick: () => map.flyTo([c.lat, c.lng], 14) }));
      actions.append(h('a', { class: 'small', href: gmapsDir(c), target: '_blank', rel: 'noopener', text: 'Route' }));
    }
    if (canWrite()) {
      const sel = h('select', { class: 'small', 'aria-label': `Status van ${c.name}` },
        Object.entries(STATUS).map(([v, l]) => h('option', { value: v, text: l, selected: v === status })));
      sel.addEventListener('change', () => save((doc) => {
        const x = entry(doc, stopId).campings.find((k) => k.id === c.id); if (x) x.status = sel.value;
      }, { ok: `${c.name}: ${STATUS[sel.value].toLowerCase()}` }));
      actions.append(sel);
      actions.append(h('button', { type: 'button', class: 'small', text: typeof c.lat === 'number' ? 'Verplaats' : 'Zet op kaart', onclick: () => {
        startPicking((lat, lng) => save((doc) => {
          const x = entry(doc, stopId).campings.find((k) => k.id === c.id); if (x) { x.lat = lat; x.lng = lng; }
        }, { ok: 'Locatie opgeslagen' }));
      } }));
      actions.append(confirmButton('Verwijder', () => save((doc) => {
        const e = entry(doc, stopId); e.campings = e.campings.filter((k) => k.id !== c.id);
      }, { ok: 'Camping verwijderd' })));
    }
    if (actions.childElementCount) card.append(actions);
    return card;
  }

  function campingForm(stopId) {
    let picked = null;
    const name = h('input', { type: 'text', id: 'campName', placeholder: 'Bijv. Lake Tekapo Holiday Park', 'data-keep': 'campName' });
    const url = h('input', { type: 'url', id: 'campUrl', inputmode: 'url', placeholder: 'Website of Google Maps link', 'data-keep': 'campUrl' });
    const note = h('input', { type: 'text', id: 'campNote', placeholder: 'Prijs, powered site, tips…', 'data-keep': 'campNote' });
    const status = h('select', { id: 'campStatus' }, Object.entries(STATUS).map(([v, l]) => h('option', { value: v, text: l })));
    const noPlace = 'Nog geen plek op de kaart. Plak een Google Maps link met coördinaten, of kies hem op de kaart.';
    const where = h('p', { class: 'hint', text: noPlace });
    const setWhere = () => { where.textContent = picked ? `Plek op de kaart: ${picked.lat.toFixed(4)}, ${picked.lng.toFixed(4)}` : noPlace; };
    url.addEventListener('input', () => { const c = coordsFromUrl(url.value); if (c) { picked = c; setWhere(); } });
    const submit = h('button', { type: 'submit', class: 'primary', text: 'Camping toevoegen' });
    const form = h('form', { class: 'form', onsubmit: async (ev) => {
      ev.preventDefault();
      const n = name.value.trim();
      if (!n) { name.focus(); toast('Geef de camping een naam.', true); return; }
      const item = { id: uid('c'), name: n, url: safeUrl(url.value.trim()) || '', note: note.value.trim(), status: status.value, added: localDate() };
      if (picked) { item.lat = picked.lat; item.lng = picked.lng; }
      submit.disabled = true;
      const before = [name.value, url.value, note.value];
      name.value = url.value = note.value = '';
      const ok = await save((doc) => { const e = entry(doc, stopId); if (!e.campings.some((k) => k.id === item.id)) e.campings.push(item); },
        { optimistic: false, ok: 'Camping toegevoegd' });
      submit.disabled = false;
      if (!ok) [name.value, url.value, note.value] = before;
    } },
      h('label', { for: 'campName', text: 'Naam camping' }), name,
      h('div', { class: 'row' },
        h('div', null, h('label', { for: 'campUrl', text: 'Link' }), url),
        h('div', null, h('label', { for: 'campStatus', text: 'Status' }), status)),
      h('label', { for: 'campNote', text: 'Notitie' }), note,
      where,
      h('div', { class: 'btnrow' },
        h('button', { type: 'button', class: 'ghost', text: 'Kies op kaart', onclick: () => startPicking((lat, lng) => { picked = { lat, lng }; setWhere(); form.scrollIntoView({ block: 'center', behavior: 'smooth' }); }) }),
        h('span', { class: 'grow' }),
        submit));
    return form;
  }

  function renderStopDetail(p) {
    const s = state.byId[state.sel.id];
    const e = peek(s.id);
    const idx = state.stops.indexOf(s);
    const prev = state.stops[idx - 1], next = state.stops[idx + 1];
    const isl = state.route.islands[s.island];
    const planned = plannedRefs();
    const stopDays = state.days.filter((d) => d.stop === s);

    const acts = h('ul', { class: 'acts' }, s.activities.map((a) => h('li', null,
      h('button', { type: 'button', class: 'act', onclick: () => map.flyTo([a.lat, a.lng], 13) },
        h('i', { class: 'pip' }),
        h('span', null, h('b', { text: a.name }), h('span', { text: a.tip }),
          planned.has(a.id) ? h('span', { class: 'planned', text: `Gepland op ${fmtDate(planned.get(a.id))}` }) : null)))));

    const order = { geboekt: 0, favoriet: 1, idee: 2 };
    const camps = [...e.campings].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3));

    const det = h('div', { class: 'detail' },
      h('div', { class: 'dnav' },
        h('button', { type: 'button', class: 'iconbtn', onclick: () => go(null, 'stops'), text: '‹ Alle stops' }),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Vorige stop', disabled: !prev, onclick: () => prev && go({ type: 'stop', id: prev.id }), text: '‹' }),
        h('button', { type: 'button', class: 'iconbtn', 'aria-label': 'Volgende stop', disabled: !next, onclick: () => next && go({ type: 'stop', id: next.id }), text: '›' })),
      h('div', { class: 'dhead' },
        h('span', { class: 'eyebrow', text: `Stop ${s.seq} · ${isl.name}` }),
        h('h2', { text: s.name }),
        h('div', { class: 'facts' },
          h('span', { class: 'fact', text: `${range(s)} · ${nightsLabel(s.nights)}` }),
          s.arrive ? h('span', { class: 'fact', text: s.arrive }) : null,
          s.sleep ? h('span', { class: 'fact sleep', text: s.sleep }) : null),
        h('div', { class: 'daychips' }, stopDays.map((d) => h('button', { type: 'button', class: 'poolbtn' + (d.date === todayNZ() ? ' today' : ''), onclick: () => go({ type: 'day', id: d.date }), text: `Dag ${d.n} · ${fmtDate(d.date)}` })))),
      placeSection(s),
      h('section', { class: 'sec' }, h('h3', null, 'Activiteiten'), acts),
      ideasSection(s, {}),
      h('section', { class: 'sec', id: 'sec-camp' },
        h('h3', null, h('span', { text: s.sleep ? 'Campings en slapen' : 'Campings' }), h('span', { text: e.campings.length || '' })),
        camps.length ? camps.map((c) => campingCard(s.id, c)) : h('p', { class: 'hint', text: 'Nog geen campings toegevoegd.' }),
        canWrite() ? campingForm(s.id) : null),
      h('section', { class: 'sec' },
        h('h3', null, h('span', { text: "Reels, video's en links" }), h('span', { text: e.links.length || '' })),
        e.links.length ? e.links.map((l) => mediaCard(s.id, l, { showDay: true })) : h('p', { class: 'hint', text: 'Nog geen reels of links. Plak bijvoorbeeld een Instagram reel van deze plek.' }),
        canWrite() ? h('button', { type: 'button', class: 'ghost', text: '+ Reel of link toevoegen', onclick: () => openReel('', 'stop:' + s.id) }) : null),
      notesEditor({
        key: s.id, value: e.notes, title: 'Notities', placeholder: 'Wat willen jullie hier doen, eten, onthouden…',
        onSave: (text) => save((doc) => { entry(doc, s.id).notes = text; }, { optimistic: false, ok: 'Notitie opgeslagen' }),
      }));
    p.append(det);
  }

  /* ---------- weergave ---------- */
  function renderPanel() {
    if (!state.route) return;
    const p = $('#panelBody');
    // Bewaar wat er in invoervelden staat (en de focus) als het paneel opnieuw wordt opgebouwd.
    const kept = {};
    p.querySelectorAll('[data-keep]').forEach((el) => { kept[el.dataset.keep] = el.value; });
    const focusKey = document.activeElement?.dataset?.keep;
    p.replaceChildren();
    if (state.readOnly && state.view === 'admin') state.view = 'days';
    document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === state.view)));
    document.body.classList.toggle('admin-mode', state.view === 'admin' && !state.sel);
    if (!state.sel) (state.view === 'admin' ? renderAdmin : state.view === 'days' ? renderDayList : renderStopList)(p);
    else (state.sel.type === 'day' ? renderDayDetail : renderStopDetail)(p);
    p.querySelectorAll('[data-keep]').forEach((el) => {
      const k = el.dataset.keep;
      if (k in kept && !k.startsWith('ta-')) el.value = kept[k];
      if (k === focusKey) el.focus({ preventScroll: true });
    });
  }

  /* Opnieuw tekenen na een wijziging, zonder dat de scrollpositie verspringt. */
  function rerender() {
    restoringScroll = true;
    const panel = $('#panel');
    const y = window.scrollY, py = panel.scrollTop;
    renderPanel();
    renderMap();
    window.scrollTo(0, y); panel.scrollTop = py;
    restoringScroll = false;
  }

  /* ---------- navigatie ---------- */
  function hashFor(sel, view) {
    if (!sel) return view === 'stops' ? '#stops' : view === 'admin' ? '#beheren' : '';
    return sel.type === 'day' ? '#dag-' + sel.id : '#' + sel.id;
  }
  function parseHash() {
    const raw = decodeURIComponent(location.hash.slice(1));
    if (!raw) return { sel: null, view: 'days' };
    if (raw === 'stops' || raw === 'dagen') return { sel: null, view: raw === 'stops' ? 'stops' : 'days' };
    if (raw === 'beheren') return { sel: null, view: state.readOnly ? 'days' : 'admin' };
    const m = raw.match(/^dag-(\d{4}-\d{2}-\d{2})$/);
    if (m && state.dayByDate[m[1]]) return { sel: { type: 'day', id: m[1] }, view: 'days' };
    if (state.byId[raw]) return { sel: { type: 'stop', id: raw }, view: 'stops' };
    return null;
  }

  function go(sel, view, scrollTo) {
    stopPicking();
    const prevKey = JSON.stringify(state.sel);
    if (sel && sel.type === 'day' && !state.dayByDate[sel.id]) sel = null;
    if (sel && sel.type === 'stop' && !state.byId[sel.id]) sel = null;
    state.sel = sel;
    state.view = view || (sel ? (sel.type === 'day' ? 'days' : 'stops') : state.view);
    if (state.view !== 'admin') store.set(KEY.view, state.view);
    if (state.view !== 'admin' && state.admin && !adminDirty()) state.admin = null; // concept zonder wijzigingen niet bewaren
    if (sel) {
      const isl = sel.type === 'day' ? state.dayByDate[sel.id].island : state.byId[sel.id].island;
      if (state.island !== 'alles' && state.island !== isl) setIsland(isl, { keepSelection: true });
    }
    const hsh = hashFor(sel, state.view);
    if (location.hash !== hsh) history.replaceState(null, '', hsh || location.pathname + location.search);
    renderPanel();
    renderMap();
    fitSelection();
    const panel = $('#panel');
    if (scrollTo) {
      requestAnimationFrame(() => $(scrollTo)?.scrollIntoView({ block: 'start' }));
    } else if (matchMedia('(max-width: 860px)').matches) {
      if (prevKey !== JSON.stringify(state.sel)) panel.scrollIntoView({ block: 'start' });
    } else panel.scrollTop = 0;
  }

  function setIsland(isl, opts = {}) {
    state.island = isl;
    store.set(KEY.island, isl);
    document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.island === isl)));
    drawRoute();
    if (!opts.keepSelection) {
      state.sel = null;
      history.replaceState(null, '', hashFor(null, state.view) || location.pathname + location.search);
      renderPanel();
      renderMap();
      fitSelection();
    }
  }

  function bindMapSize() {
    const b = $('#mapSize');
    const apply = (min) => {
      document.body.classList.toggle('map-min', min);
      b.setAttribute('aria-pressed', String(min));
      b.textContent = min ? 'Kaart groter' : 'Kaart kleiner';
      setTimeout(() => map && map.invalidateSize(), 220);
    };
    apply(store.get(KEY.mapMin) === '1');
    b.addEventListener('click', () => { const min = !document.body.classList.contains('map-min'); store.set(KEY.mapMin, min ? '1' : '0'); apply(min); });
  }

  /* ---------- service worker ---------- */
  function registerSW() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.register('sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) return;
      toast('Er is een nieuwe versie van de app.', false, { sticky: true, action: 'Verversen', onAction: () => location.reload() });
    });
  }

  /* ---------- reis beheren (route.json bewerken) ---------- */
  /* Werkt op een kopie (concept). Data worden steeds opnieuw berekend vanaf de startdatum; pas bij
     "Opslaan" gaat de nieuwe route naar de server. Stop-ids veranderen nooit: notities, ideeën,
     plekinfo en dagplanningen (sleutel "<stopId>@<dag>") blijven er dus aan hangen. */
  const inNZ = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng) && lat >= -48 && lat <= -34 && lng >= 165 && lng <= 179;
  function slugify(t) {
    return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  }
  function uniqueId(base, taken) {
    let id = base || 'stop';
    if (!/^[a-z0-9]/.test(id)) id = 'stop-' + id;
    let c = id, i = 2;
    while (taken.has(c)) c = `${id}-${i++}`;
    return c;
  }
  const guessIsland = (lat, lng) => (lat > -40.5 ? 'noord' : lat < -41.75 ? 'zuid' : lng >= 174.6 ? 'noord' : 'zuid');
  const round5 = (x) => Math.round(x * 1e5) / 1e5;

  function adminIds() {
    const a = state.admin;
    return new Set([...a.draft.stops, ...a.draft.deleted, ...a.base.stops, ...(a.base.deleted || [])].map((s) => s.id));
  }
  function adminActIds() {
    const ids = new Set();
    for (const s of [...state.admin.draft.stops, ...state.admin.draft.deleted]) (s.activities || []).forEach((x) => ids.add(x.id));
    return ids;
  }

  function ferryCheck(dr) {
    if (!dr.ferry) return { ok: true, none: true };
    const st = dr.stops, sw = [];
    for (let i = 1; i < st.length; i++) if (st[i].island !== st[i - 1].island) sw.push(i);
    if (sw.length === 1) return { ok: true, date: st[sw[0]].from, from: st[sw[0] - 1], to: st[sw[0]] };
    return { ok: false, msg: sw.length === 0 ? 'Er is geen overgang meer tussen de eilanden; de ferry-datum is niet aangepast.' : 'De route wisselt meer dan één keer van eiland; controleer de ferry zelf.' };
  }
  /* Rekent alle data opnieuw uit vanaf de startdatum en zet de ferry op de dag van de eilandwissel. */
  function recompute() {
    const a = state.admin, dr = a.draft;
    let cur = a.start;
    dr.stops.forEach((s) => { s.from = cur; s.to = addDays(cur, s.nights); cur = s.to; });
    const f = ferryCheck(dr);
    if (f.date) dr.ferry.date = f.date;
    return f;
  }

  /* Wat hangt er aan een stop? Voor waarschuwingen bij verwijderen. */
  function stopData(id) {
    const e = peek(id);
    const days = isObj(state.notes[DAYS_KEY]) ? state.notes[DAYS_KEY] : {};
    let plans = 0;
    for (const [k, v] of Object.entries(days)) if (k.startsWith(id + '@') && isObj(v)) plans += (v.items || []).length + (v.note ? 1 : 0);
    const parts = [];
    if (e.notes.trim()) parts.push('notities');
    if (e.links.length) parts.push(plural(e.links.length, 'reel/link', 'reels/links'));
    if (e.campings.length) parts.push(plural(e.campings.length, 'camping', 'campings'));
    if (plans) parts.push(plural(plans, 'planningsitem', 'planningsitems'));
    const ideas = suggFor(id).length;
    if (ideas) parts.push(plural(ideas, 'idee', 'ideeën'));
    if (placeOf(id)) parts.push('plekinfo');
    return { total: parts.length, label: parts.join(', ') };
  }

  function validKeys(stops) {
    const v = new Set();
    stops.forEach((s, i) => { const max = i === stops.length - 1 ? s.nights : s.nights - 1; for (let k = 0; k <= max; k++) v.add(`${s.id}@${k}`); });
    return v;
  }

  function adminChanges() {
    const a = state.admin, B = a.base, D = a.draft;
    const lines = [], warn = [];
    const bById = Object.fromEntries(B.stops.map((s) => [s.id, s]));
    const dIds = new Set(D.stops.map((s) => s.id));
    const bDel = new Set((B.deleted || []).map((s) => s.id));
    if (!D.stops.length) return { lines: ['Geen stops over'], warn: ['Een route heeft minstens één stop nodig.'], blocked: true };
    if (B.stops[0].from !== D.stops[0].from) lines.push(`Startdatum: ${fmtDate(B.stops[0].from)} → ${fmtDate(D.stops[0].from)}`);
    D.stops.forEach((s) => { if (!bById[s.id]) lines.push(bDel.has(s.id) ? `Teruggezet: ${s.name}` : `Nieuwe stop: ${s.name} (${nightsLabel(s.nights)})`); });
    B.stops.forEach((s) => {
      if (dIds.has(s.id)) return;
      lines.push(`Verwijderd: ${s.name}`);
      const c = stopData(s.id);
      if (c.total) warn.push(`${s.name} heeft ${c.label}. Dat blijft bewaard onder "Verwijderde stops" en komt terug als je de stop terugzet.`);
    });
    const common = D.stops.filter((s) => bById[s.id]);
    common.forEach((s) => {
      const o = bById[s.id];
      if (o.name !== s.name) lines.push(`Naam: ${o.name} → ${s.name}`);
      if (o.nights !== s.nights) lines.push(`${s.name}: ${o.nights} → ${nightsLabel(s.nights)}`);
      if (o.island !== s.island) lines.push(`${s.name}: nu op het ${state.route.islands?.[s.island]?.name || s.island}`);
      const other = ['sleep', 'arrive', 'lat', 'lng'].some((k) => (o[k] || '') !== (s[k] || '')) || JSON.stringify(o.activities || []) !== JSON.stringify(s.activities || []);
      if (other) lines.push(`${s.name}: gegevens aangepast`);
    });
    const bOrder = B.stops.map((s) => s.id).filter((id) => dIds.has(id));
    if (bOrder.join() !== common.map((s) => s.id).join()) lines.push('De volgorde van de stops is veranderd');
    const shifts = {};
    common.forEach((s) => { const d = diffDays(bById[s.id].from, s.from); if (d) (shifts[d] = shifts[d] || []).push(s.name); });
    Object.keys(shifts).map(Number).sort((x, y) => x - y).forEach((d) => {
      const n = shifts[d].length;
      lines.push(`${plural(n, 'stop', 'stops')} ${n === 1 ? 'schuift' : 'schuiven'} ${plural(Math.abs(d), 'dag', 'dagen')} ${d > 0 ? 'op' : 'naar voren'}`);
    });
    const bEnd = B.stops[B.stops.length - 1].to, dEnd = D.stops[D.stops.length - 1].to;
    if (bEnd !== dEnd) lines.push(`Einddatum: ${fmtDate(bEnd)} → ${fmtDate(dEnd)}`);
    if (B.ferry && D.ferry && B.ferry.date !== D.ferry.date) lines.push(`Ferry: ${fmtDate(B.ferry.date)} → ${fmtDate(D.ferry.date)}`);
    const fc = ferryCheck(D);
    if (!fc.ok) warn.push(fc.msg);
    // Dagplanningen en reels die buiten de nieuwe nachten vallen (blijven bewaard).
    const before = validKeys(B.stops), after = validKeys(D.stops);
    const lost = new Set();
    const days = isObj(state.notes[DAYS_KEY]) ? state.notes[DAYS_KEY] : {};
    for (const [k, v] of Object.entries(days)) {
      if (dIds.has(k.split('@')[0]) && before.has(k) && !after.has(k) && isObj(v) && ((v.items || []).length || v.note)) lost.add(k);
    }
    D.stops.forEach((s) => peek(s.id).links.forEach((l) => { if (l.day && before.has(l.day) && !after.has(l.day)) lost.add(l.day); }));
    if (lost.size) {
      const names = [...lost].map((k) => { const [id, n] = k.split('@'); return `${D.stops.find((x) => x.id === id)?.name} dag ${+n + 1}`; });
      warn.push(`${plural(lost.size, 'dag met planning of reels valt', 'dagen met planning of reels vallen')} weg (${names.join(', ')}). Niets wordt gewist: verleng je later weer, dan komt het terug.`);
    }
    return { lines, warn, blocked: false };
  }

  const adminDirty = () => state.admin && JSON.stringify(cleanRoute(state.admin.draft)) !== JSON.stringify(cleanRoute(state.admin.base));
  function cleanRoute(r) {
    const out = clone(r);
    out.deleted = (out.deleted || []);
    out.stops.forEach((s) => { ['sleep', 'arrive'].forEach((k) => { if (s[k] === '' || s[k] == null) delete s[k]; }); });
    if (!out.deleted.length) delete out.deleted;
    return out;
  }

  function startAdmin() {
    if (!canWrite() || !state.routeSrv) { toast(state.api ? 'Offline: beheren kan weer zodra er verbinding is.' : 'Alleen lezen: deze versie van de site heeft geen opslag.', true); return false; }
    const base = clone(state.routeSrv.data);
    const draft = clone(base);
    draft.deleted = draft.deleted || [];
    draft.stops.forEach((s) => { s.activities = Array.isArray(s.activities) ? s.activities : []; });
    state.admin = { base, draft, etag: state.routeSrv.etag, start: base.stops[0].from, editing: null, adding: null, remote: false };
    return true;
  }
  function exitAdmin() {
    if (adminDirty() && !confirm('Je hebt wijzigingen die nog niet zijn opgeslagen. Weggooien?')) return;
    state.admin = null;
    drawRoute();
    go(null, 'stops');
  }
  function adminRender() { recompute(); renderPanel(); renderMap(); }

  /* Alleen de samenvatting bijwerken (tijdens typen geen hele herbouw). */
  function updateAdminBar() {
    recompute();
    const bar = $('#admBar');
    if (bar) bar.replaceWith(adminBar());
    document.querySelectorAll('[data-dates]').forEach((el) => {
      const s = state.admin.draft.stops.find((x) => x.id === el.dataset.dates);
      if (s) el.textContent = `${fmtDate(s.from)} – ${fmtDate(s.to)}`;
    });
  }

  function adminBar() {
    const a = state.admin, D = a.draft;
    const nights = D.stops.reduce((t, s) => t + s.nights, 0);
    const end = D.stops.length ? D.stops[D.stops.length - 1].to : a.start;
    const ch = adminDirty() ? adminChanges() : null;
    return h('div', { class: 'adm-bar', id: 'admBar' },
      h('div', { class: 'adm-sum' },
        h('b', { text: `${fmtDate(a.start)} – ${fmtDate(end)}` }),
        h('span', { text: `${plural(nights, 'nacht', 'nachten')} · ${plural(D.stops.length, 'stop', 'stops')}` }),
        ch ? h('span', { class: 'adm-dirty', text: plural(ch.lines.length, 'wijziging', 'wijzigingen') + (ch.warn.length ? ' · let op' : '') }) : h('span', { class: 'adm-clean', text: 'Geen wijzigingen' })),
      h('div', { class: 'adm-bar-btns' },
        h('button', { type: 'button', class: 'ghost', disabled: !ch, text: 'Herstel', onclick: () => { if (confirm('Alle niet-opgeslagen wijzigingen weggooien?')) { startAdmin(); adminRender(); } } }),
        h('button', { type: 'button', class: 'primary', disabled: !ch, text: 'Bekijk en opslaan', onclick: openAdminPreview })));
  }

  /* --- Nominatim (OpenStreetMap) zoeken: alleen op verzoek, max 1 per seconde, met cache --- */
  const geoCache = new Map();
  let geoLast = 0;
  async function geocode(q) {
    const key = q.trim().toLowerCase();
    if (geoCache.has(key)) return geoCache.get(key);
    const wait = geoLast + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    geoLast = Date.now();
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&countrycodes=nz&limit=6&accept-language=nl&q=' + encodeURIComponent(q.trim());
    const r = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!r.ok) throw new Error('status ' + r.status);
    const out = (await r.json()).map((x) => ({
      name: x.name || String(x.display_name || '').split(',')[0],
      sub: String(x.display_name || '').split(',').slice(1, 4).join(',').trim(),
      lat: round5(+x.lat), lng: round5(+x.lon),
    })).filter((x) => inNZ(x.lat, x.lng));
    geoCache.set(key, out);
    return out;
  }
  function placeSearch(onPick, placeholder = 'Zoek een plaats, bijv. Kaikōura') {
    const inp = h('input', { type: 'search', placeholder, 'aria-label': 'Plaats zoeken', enterkeyhint: 'search', 'data-keep': 'geo-q' });
    const btn = h('button', { type: 'submit', class: 'ghost', text: 'Zoeken' });
    const list = h('div', { class: 'geo-results', role: 'list' });
    const form = h('form', { class: 'geo', role: 'search', onsubmit: async (ev) => {
      ev.preventDefault();
      const q = inp.value.trim();
      if (q.length < 2) { inp.focus(); return; }
      btn.disabled = true; btn.textContent = 'Zoeken…';
      list.replaceChildren();
      try {
        const res = await geocode(q);
        list.replaceChildren(...(res.length ? res.map((x) => h('button', { type: 'button', class: 'geo-hit', role: 'listitem', onclick: () => onPick(x) },
          h('b', { text: x.name }), h('span', { text: x.sub }))) : [h('p', { class: 'hint', text: 'Niets gevonden in Nieuw-Zeeland. Probeer een andere naam, of tik de plek aan op de kaart.' })]));
      } catch {
        list.replaceChildren(h('p', { class: 'hint', text: 'Zoeken lukt nu niet (geen verbinding?). Tik de plek aan op de kaart.' }));
      } finally { btn.disabled = false; btn.textContent = 'Zoeken'; }
    } }, h('div', { class: 'geo-row' }, inp, btn), list, h('p', { class: 'geo-credit', text: 'Zoeken via OpenStreetMap Nominatim' }));
    return form;
  }

  function stepper(value, onChange, label) {
    return h('div', { class: 'stepper', role: 'group', 'aria-label': label },
      h('button', { type: 'button', 'aria-label': 'Eén nacht minder', disabled: value <= 1, onclick: () => onChange(value - 1), text: '−' }),
      h('span', { class: 'stepper-v', text: nightsLabel(value) }),
      h('button', { type: 'button', 'aria-label': 'Eén nacht meer', disabled: value >= 60, onclick: () => onChange(value + 1), text: '+' }));
  }

  function field(label, input) { return h('label', { class: 'fld' }, h('span', { text: label }), input); }
  function textInput(value, onInput, attrs = {}) {
    const el = h('input', { type: 'text', ...attrs });
    el.value = value ?? '';
    el.addEventListener('input', () => { onInput(el.value); updateAdminBar(); });
    return el;
  }

  function coordEditor(obj, label = 'Locatie') {
    const lat = h('input', { type: 'text', inputmode: 'decimal', 'aria-label': 'Breedtegraad', value: obj.lat ?? '' });
    const lng = h('input', { type: 'text', inputmode: 'decimal', 'aria-label': 'Lengtegraad', value: obj.lng ?? '' });
    const msg = h('span', { class: 'hint' });
    const upd = () => {
      const la = parseFloat(lat.value.replace(',', '.')), ln = parseFloat(lng.value.replace(',', '.'));
      if (inNZ(la, ln)) { obj.lat = round5(la); obj.lng = round5(ln); msg.textContent = ''; updateAdminBar(); renderMap(); }
      else msg.textContent = 'Deze coördinaten liggen niet in Nieuw-Zeeland.';
    };
    lat.addEventListener('change', upd); lng.addEventListener('change', upd);
    return h('div', { class: 'fld' }, h('span', { text: label }),
      h('div', { class: 'coord-row' }, lat, lng,
        h('button', { type: 'button', class: 'ghost', text: 'Kies op kaart', onclick: () => startPicking((la, ln) => { obj.lat = la; obj.lng = ln; adminRender(); }) })),
      msg);
  }

  function activitiesEditor(s) {
    const list = h('div', { class: 'adm-acts' });
    s.activities.forEach((act, i) => {
      list.append(h('div', { class: 'adm-act' },
        h('div', { class: 'adm-act-main' },
          textInput(act.name, (v) => { act.name = v; }, { 'aria-label': 'Naam activiteit', placeholder: 'Naam' }),
          textInput(act.tip || '', (v) => { if (v) act.tip = v; else delete act.tip; }, { 'aria-label': 'Tip', placeholder: 'Tip (optioneel)' })),
        h('div', { class: 'adm-act-btns' },
          h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': 'Op kaart kiezen', title: `${act.lat}, ${act.lng}`, text: '⌖', onclick: () => startPicking((la, ln) => { act.lat = la; act.lng = ln; adminRender(); }) }),
          h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': 'Omhoog', disabled: i === 0, text: '↑', onclick: () => { [s.activities[i - 1], s.activities[i]] = [s.activities[i], s.activities[i - 1]]; adminRender(); } }),
          confirmButton('×', () => { s.activities.splice(i, 1); adminRender(); }))));
    });
    const name = h('input', { type: 'text', placeholder: 'Nieuwe activiteit', 'aria-label': 'Nieuwe activiteit', 'data-keep': 'newact-' + s.id });
    const add = h('form', { class: 'addrow', onsubmit: (ev) => {
      ev.preventDefault();
      const n = name.value.trim();
      if (!n) { name.focus(); return; }
      const id = uniqueId(`${s.id}-${slugify(n) || 'activiteit'}`, adminActIds());
      s.activities.push({ id, name: n, lat: s.lat, lng: s.lng });
      name.value = '';
      adminRender();
      toast('Activiteit toegevoegd; zet hem met ⌖ op de juiste plek');
    } }, name, h('button', { type: 'submit', class: 'ghost', text: '+ Activiteit' }));
    return h('div', { class: 'fld' }, h('span', { text: 'Activiteiten' }), list, add);
  }

  function stopEditor(s, i) {
    const a = state.admin;
    const data = stopData(s.id);
    return h('div', { class: 'adm-edit' },
      field('Naam', textInput(s.name, (v) => { s.name = v; })),
      h('div', { class: 'row2' },
        field('Eiland', (() => {
          const sel = h('select', null, Object.entries(state.route.islands || { zuid: { name: 'Zuidereiland' }, noord: { name: 'Noordereiland' } }).map(([v, x]) => h('option', { value: v, text: x.name, selected: v === s.island })));
          sel.addEventListener('change', () => { s.island = sel.value; adminRender(); });
          return sel;
        })()),
        field('Slapen', textInput(s.sleep || '', (v) => { s.sleep = v; }, { placeholder: 'Hotel of camping (optioneel)' }))),
      field('Aankomst / rijtijd', textInput(s.arrive || '', (v) => { s.arrive = v; }, { placeholder: 'Bijv. Ca. 3 u rijden vanaf Christchurch' })),
      coordEditor(s),
      placeSearch((x) => { s.lat = x.lat; s.lng = x.lng; adminRender(); toast(`Locatie: ${x.name}`); }, 'Zoek een nieuwe locatie voor deze stop'),
      activitiesEditor(s),
      h('div', { class: 'adm-danger' },
        data.total ? h('p', { class: 'hint', text: `Let op: hier hangt ${data.label} aan. Bij verwijderen blijft dat bewaard en kun je de stop later terugzetten.` }) : null,
        a.draft.stops.length > 1 ? confirmButton('Stop verwijderen', () => {
          const [gone] = a.draft.stops.splice(i, 1);
          a.draft.deleted.push({ ...gone, deletedAt: localDate(), deletedIndex: i });
          a.editing = null;
          adminRender();
          toast(`${gone.name} verwijderd (nog niet opgeslagen)`);
        }) : null));
  }

  function newStopForm(index) {
    const a = state.admin;
    const nw = a.adding.stop;
    const nameIn = h('input', { type: 'text', placeholder: 'Naam van de stop', 'aria-label': 'Naam van de nieuwe stop' });
    nameIn.value = nw.name || '';
    nameIn.addEventListener('input', () => { nw.name = nameIn.value; addBtn.disabled = !(nw.name.trim() && inNZ(nw.lat, nw.lng)); });
    const addBtn = h('button', { type: 'button', class: 'primary', text: 'Stop toevoegen', disabled: !(nw.name?.trim() && inNZ(nw.lat, nw.lng)), onclick: () => {
      const id = uniqueId(slugify(nw.name), adminIds());
      const stop = { id, island: nw.island || guessIsland(nw.lat, nw.lng), name: nw.name.trim(), from: a.start, to: a.start, nights: nw.nights, lat: nw.lat, lng: nw.lng, activities: [] };
      a.draft.stops.splice(index, 0, stop);
      a.adding = null;
      a.editing = id;
      adminRender();
      toast(`${stop.name} toegevoegd (nog niet opgeslagen)`);
    } });
    const where = index === 0 ? 'aan het begin' : index >= a.draft.stops.length ? 'aan het eind' : `na ${a.draft.stops[index - 1].name}`;
    return h('li', { class: 'adm-new' },
      h('p', { class: 'pl-h', text: `Nieuwe stop ${where}` }),
      placeSearch((x) => { nw.lat = x.lat; nw.lng = x.lng; nw.island = guessIsland(x.lat, x.lng); if (!nw.name || nw.autoName) { nw.name = x.name; nw.autoName = true; } adminRender(); }),
      field('Naam', nameIn),
      h('div', { class: 'row2' },
        h('div', { class: 'fld' }, h('span', { text: 'Nachten' }), stepper(nw.nights, (v) => { nw.nights = v; adminRender(); }, 'Nachten')),
        h('div', { class: 'fld' }, h('span', { text: 'Plek' }),
          h('p', { class: 'hint', text: inNZ(nw.lat, nw.lng) ? `${nw.lat}, ${nw.lng} · ${state.route.islands?.[nw.island || guessIsland(nw.lat, nw.lng)]?.name || ''}` : 'Zoek hierboven of tik op de kaart' }),
          h('button', { type: 'button', class: 'ghost', text: 'Kies op kaart', onclick: () => startPicking((la, ln) => { nw.lat = la; nw.lng = ln; nw.island = guessIsland(la, ln); adminRender(); }) }))),
      h('div', { class: 'btnrow' }, h('button', { type: 'button', class: 'ghost', text: 'Annuleren', onclick: () => { a.adding = null; adminRender(); } }), h('span', { class: 'grow' }), addBtn));
  }

  function insertButton(index) {
    return h('li', { class: 'adm-ins' }, h('button', { type: 'button', class: 'adm-ins-btn', onclick: () => {
      state.admin.adding = { index, stop: { name: '', nights: 1, lat: NaN, lng: NaN } };
      state.admin.editing = null;
      adminRender();
    } }, index >= state.admin.draft.stops.length ? '+ Stop toevoegen aan het eind' : '+ Stop invoegen'));
  }

  function adminStopCard(s, i) {
    const a = state.admin;
    const editing = a.editing === s.id;
    const isNew = !a.base.stops.some((x) => x.id === s.id);
    const move = (dir) => { const arr = a.draft.stops; [arr[i], arr[i + dir]] = [arr[i + dir], arr[i]]; adminRender(); };
    return h('li', { class: 'adm-stop' + (editing ? ' editing' : '') + (s.island === 'noord' ? ' n' : '') },
      h('div', { class: 'adm-row' },
        h('span', { class: 'num' + (s.island === 'noord' ? ' n' : ''), text: i + 1 }),
        h('div', { class: 'adm-main' },
          h('span', { class: 'stop-name', text: s.name || '(zonder naam)' }),
          h('span', { class: 'stop-date', 'data-dates': s.id, text: `${fmtDate(s.from)} – ${fmtDate(s.to)}` }),
          isNew ? h('span', { class: 'chip idea', text: 'nieuw' }) : null),
        stepper(s.nights, (v) => { s.nights = v; adminRender(); }, `Nachten in ${s.name}`)),
      h('div', { class: 'adm-row2' },
        h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': `${s.name} omhoog`, disabled: i === 0, text: '↑', onclick: () => move(-1) }),
        h('button', { type: 'button', class: 'iconbtn sm', 'aria-label': `${s.name} omlaag`, disabled: i === a.draft.stops.length - 1, text: '↓', onclick: () => move(1) }),
        h('span', { class: 'grow' }),
        h('button', { type: 'button', class: 'small' + (editing ? ' on' : ''), text: editing ? 'Klaar' : 'Bewerken', onclick: () => { a.editing = editing ? null : s.id; a.adding = null; adminRender(); if (!editing) fitAdminStop(s); } })),
      editing ? stopEditor(s, i) : null);
  }

  function renderAdmin(p) {
    if (!state.admin && !startAdmin()) { state.view = 'stops'; renderStopList(p); return; }
    const a = state.admin;
    const fc = recompute();
    const D = a.draft;
    const startIn = h('input', { type: 'date', value: a.start, 'aria-label': 'Startdatum van de reis' });
    startIn.addEventListener('change', () => { if (/^\d{4}-\d{2}-\d{2}$/.test(startIn.value)) { a.start = startIn.value; adminRender(); } });

    const list = h('ol', { class: 'adm-list' });
    D.stops.forEach((s, i) => {
      if (a.adding && a.adding.index === i) list.append(newStopForm(i));
      else if (i > 0) list.append(insertButton(i));
      list.append(adminStopCard(s, i));
    });
    if (a.adding && a.adding.index >= D.stops.length) list.append(newStopForm(D.stops.length));
    else list.append(insertButton(D.stops.length));

    const deleted = D.deleted;
    p.append(
      h('div', { class: 'list-head' },
        h('div', null, h('h2', { text: 'Reis beheren' }), h('div', { class: 'maori', text: 'Stops toevoegen, verschuiven en nachten aanpassen' })),
        h('button', { type: 'button', class: 'iconbtn', text: 'Klaar', onclick: exitAdmin })),
      h('div', { class: 'detail adm' },
        a.remote ? h('div', { class: 'adm-warn' }, h('p', { text: 'De route is intussen op een ander apparaat aangepast.' }),
          h('button', { type: 'button', class: 'small', text: 'Nieuwste versie laden', onclick: () => { if (!adminDirty() || confirm('Je eigen wijzigingen gaan dan verloren. Doorgaan?')) { startAdmin(); adminRender(); } } })) : null,
        h('section', { class: 'sec' },
          h('h3', null, 'Reis'),
          h('div', { class: 'row2' },
            field('Startdatum', startIn),
            h('div', { class: 'fld' }, h('span', { text: 'Einddatum' }), h('b', { class: 'adm-end', text: fmtLong(D.stops[D.stops.length - 1].to) }))),
          D.ferry ? h('p', { class: 'adm-ferry' + (fc.ok ? '' : ' bad') }, h('b', { text: 'Ferry: ' }),
            fc.ok ? `${fmtLong(D.ferry.date)}, van ${fc.from.name} naar ${fc.to.name}` : fc.msg) : null,
          h('div', { class: 'btnrow' },
            h('span', { class: 'hint', text: 'Data van alle stops worden automatisch doorgerekend.' }),
            h('span', { class: 'grow' }),
            h('button', { type: 'button', class: 'linkbtn', text: 'Laatste opslag ongedaan maken', onclick: undoLastRoute }))),
        list,
        deleted.length ? h('section', { class: 'sec' },
          h('h3', null, h('span', { text: 'Verwijderde stops' }), h('span', { text: deleted.length })),
          h('p', { class: 'hint', text: 'Notities, reels, planning en ideeën van deze stops zijn bewaard. Terugzetten zet de stop weer op zijn oude plek.' }),
          deleted.map((s, j) => h('div', { class: 'adm-del' },
            h('div', null, h('b', { text: s.name }), h('span', { class: 'hint', text: ` · ${nightsLabel(s.nights)}${s.deletedAt ? ' · verwijderd ' + fmtDate(s.deletedAt) : ''}${stopData(s.id).total ? ' · ' + stopData(s.id).label : ''}` })),
            h('button', { type: 'button', class: 'small', text: 'Terugzetten', onclick: () => {
              const [st] = deleted.splice(j, 1);
              const at = Math.min(Number.isInteger(st.deletedIndex) ? st.deletedIndex : D.stops.length, D.stops.length);
              delete st.deletedAt; delete st.deletedIndex;
              D.stops.splice(at, 0, st);
              adminRender();
              toast(`${st.name} teruggezet (nog niet opgeslagen)`);
            } })))) : null),
      adminBar());
  }

  function fitAdminStop(s) {
    if (!map || !inNZ(s.lat, s.lng)) return;
    map.flyTo([s.lat, s.lng], 10, { duration: matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 0.5 });
  }

  function drawAdminMap() {
    routeLayer.clearLayers(); stopLayer.clearLayers(); detailLayer.clearLayers();
    const a = state.admin, st = a.draft.stops;
    for (let i = 1; i < st.length; i++) {
      const sameIsland = st[i].island === st[i - 1].island;
      L.polyline([[st[i - 1].lat, st[i - 1].lng], [st[i].lat, st[i].lng]], {
        color: cssVar(st[i].island === 'noord' && sameIsland ? '--route-n' : sameIsland ? '--route' : '--muted'), weight: 3, opacity: .9, dashArray: sameIsland ? null : '4 7',
      }).addTo(routeLayer);
    }
    st.forEach((s, i) => {
      const on = a.editing === s.id;
      const m = L.marker([s.lat, s.lng], {
        draggable: on, zIndexOffset: on ? 1000 : 0, title: s.name,
        icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], html: `<div class="mk ${s.island === 'noord' ? 'n' : ''} ${on ? 'on' : ''}">${i + 1}</div>` }),
      }).bindTooltip(esc(`${i + 1}. ${s.name}${on ? ' (sleep om te verplaatsen)' : ''}`), { direction: 'top', offset: [0, -12] });
      m.on('click', () => { a.editing = s.id; a.adding = null; adminRender(); });
      m.on('dragend', () => {
        const ll = m.getLatLng();
        if (inNZ(ll.lat, ll.lng)) { s.lat = round5(ll.lat); s.lng = round5(ll.lng); }
        adminRender();
      });
      m.addTo(stopLayer);
      if (on) s.activities.forEach((x) => L.circleMarker([x.lat, x.lng], { radius: 6, color: cssVar('--hot'), weight: 2, fillColor: cssVar('--panel'), fillOpacity: 1 }).bindTooltip(esc(x.name), { direction: 'top' }).addTo(detailLayer));
    });
    const nw = a.adding?.stop;
    if (nw && inNZ(nw.lat, nw.lng)) {
      L.marker([nw.lat, nw.lng], { icon: L.divIcon({ className: '', iconSize: [26, 26], iconAnchor: [13, 13], html: '<div class="mk on">+</div>' }) }).addTo(detailLayer);
    }
  }

  function openAdminPreview() {
    const ch = adminChanges();
    let dlg = $('#admDlg');
    if (!dlg) { dlg = h('dialog', { id: 'admDlg', 'aria-labelledby': 'admDlgTitle' }); document.body.append(dlg); }
    const status = h('p', { class: 'dlg-status', role: 'status' });
    const saveBtn = h('button', { type: 'button', class: 'primary', text: 'Opslaan', disabled: ch.blocked, onclick: async () => {
      saveBtn.disabled = true; status.className = 'dlg-status'; status.textContent = 'Opslaan…';
      const r = await saveRoute(false);
      if (r.ok) { dlg.close(); return; }
      saveBtn.disabled = false;
      status.className = 'dlg-status err';
      if (r.conflict) {
        status.textContent = 'De route is intussen op een ander apparaat aangepast.';
        actions.prepend(h('button', { type: 'button', class: 'ghost', text: 'Toch mijn versie opslaan', onclick: async () => { const r2 = await saveRoute(true); if (r2.ok) dlg.close(); else status.textContent = r2.msg; } }));
      } else status.textContent = r.msg;
    } });
    const actions = h('div', { class: 'dlg-actions' }, h('span', { class: 'grow' }), h('button', { type: 'button', class: 'ghost', text: 'Terug', onclick: () => dlg.close() }), saveBtn);
    dlg.replaceChildren(h('div', { class: 'dlg' },
      h('h2', { id: 'admDlgTitle', text: 'Wijzigingen opslaan?' }),
      h('ul', { class: 'adm-changes' }, ch.lines.map((t) => h('li', { text: t }))),
      ch.warn.length ? h('div', { class: 'adm-warn' }, ch.warn.map((t) => h('p', { text: t }))) : null,
      h('p', { class: 'hint', text: 'Na het opslaan kun je dit met "Laatste opslag ongedaan maken" terugdraaien.' }),
      status, actions));
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  }

  async function saveRoute(force) {
    const a = state.admin;
    recompute();
    const body = cleanRoute(a.draft);
    let r;
    try {
      r = await fetch('api/route', { method: 'PUT', cache: 'no-store', headers: { 'Content-Type': 'application/json', 'If-Match': force ? '*' : a.etag }, body: JSON.stringify(body) });
    } catch { return { ok: false, msg: 'Geen verbinding met de server. Niet opgeslagen.' }; }
    if (r.status === 412) { const j = await r.json(); a.remoteData = j.data; return { ok: false, conflict: true }; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { ok: false, msg: j.message ? `Niet opgeslagen: ${j.message}` : `Opslaan mislukt (status ${r.status}).` };
    state.routeSrv = { data: body, etag: j.etag };
    applyRoute(body);
    startAdmin();
    adminRender();
    toast('Route opgeslagen');
    return { ok: true };
  }

  async function undoLastRoute() {
    if (!state.routeSrv) return;
    if (adminDirty() && !confirm('Je niet-opgeslagen wijzigingen gaan verloren. Doorgaan?')) return;
    if (!confirm('De route terugzetten naar de versie van vóór de laatste opslag?')) return;
    let r;
    try { r = await fetch('api/route/undo', { method: 'POST', cache: 'no-store', headers: { 'If-Match': state.routeSrv.etag } }); } catch { toast('Geen verbinding met de server.', true); return; }
    const j = await r.json().catch(() => ({}));
    if (r.status === 412) { state.routeSrv = { data: j.data, etag: j.etag }; applyRoute(j.data); startAdmin(); adminRender(); toast('De route was net op een ander apparaat aangepast; bekijk hem en probeer opnieuw.', true); return; }
    if (!r.ok) { toast(j.message || `Ongedaan maken lukte niet (status ${r.status}).`, true); return; }
    state.routeSrv = { data: j.data, etag: j.etag };
    applyRoute(j.data);
    startAdmin();
    adminRender();
    toast('Laatste opslag ongedaan gemaakt');
  }

  /* ---------- start ---------- */
  /* Zet een (nieuwe) route in de app: stops, dagen, kop. Ook na opslaan of ongedaan maken in beheer. */
  function applyRoute(route) {
    state.route = route;
    state.stops = route.stops.map((x, i) => ({ ...x, seq: i + 1, activities: Array.isArray(x.activities) ? x.activities : [] }));
    state.byId = {};
    state.stops.forEach((x) => { state.byId[x.id] = x; });
    buildDays();
    const first = state.stops[0], last = state.stops[state.stops.length - 1];
    $('#sub').textContent = `${fmtDate(first.from)} tot ${fmtDate(last.to)} ${last.to.slice(0, 4)}`;
    renderProgress();
    if (state.sel && ((state.sel.type === 'stop' && !state.byId[state.sel.id]) || (state.sel.type === 'day' && !state.dayByDate[state.sel.id]))) state.sel = null;
    if (map && !state.admin) drawRoute();
  }


  async function boot() {
    $('#pickCancel').addEventListener('click', stopPicking);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.picking) stopPicking(); });
    document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => setIsland(b.dataset.island)));
    document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => go(null, b.dataset.view)));
    $('#btnToday').addEventListener('click', goToday);
    $('#btnAdmin').addEventListener('click', () => {
      if (state.readOnly) { if (state.adminUrl) location.href = state.adminUrl + location.hash; return; }
      go(null, 'admin');
    });
    bindReelDialog();
    registerSW();

    if (typeof L !== 'undefined') initMap();
    else $('#map').append(h('p', { class: 'empty', text: 'De kaart kon niet worden geladen.' }));
    bindMapSize();

    let data;
    try { data = await loadData(); } catch {
      $('#panelBody').replaceChildren(h('p', { class: 'empty', text: 'De route kon niet worden geladen. Controleer de verbinding en ververs de pagina.' }));
      return;
    }
    state.route = data.route;
    state.notes = clone(data.notes);
    state.sugg = clone(isObj(data.sugg) ? data.sugg : {});
    state.places = isObj(data.places) ? data.places : {};
    applyRoute(state.route);
    updateNet();

    if (!['zuid', 'noord', 'alles'].includes(state.island)) state.island = 'zuid';
    const rawHash = location.hash.slice(1);
    const parsed = parseHash();
    setIsland(state.island, { keepSelection: true });
    if (rawHash === 'vandaag') goToday();
    else if (parsed && parsed.sel) go(parsed.sel);
    else if (parsed && rawHash) go(null, parsed.view);
    else if (tripStatus().phase === 'tijdens') goToday(); // tijdens de reis opent de app op vandaag
    else go(null, state.view);
    if (!handleShareTarget() && rawHash === 'reel') { history.replaceState(null, '', location.pathname); openReel(); }

    window.addEventListener('hashchange', () => {
      if (location.hash === '#vandaag') { goToday(); return; }
      if (location.hash === '#reel') { openReel(); return; }
      const ph = parseHash();
      if (ph && JSON.stringify(ph.sel) !== JSON.stringify(state.sel)) go(ph.sel, ph.view);
    });
    window.addEventListener('resize', () => map && map.invalidateSize());
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
    window.addEventListener('online', refresh);
    window.addEventListener('offline', () => { state.offline = true; updateNet(); rerender(); });
    setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, 60000);
  }

  boot();
})();
