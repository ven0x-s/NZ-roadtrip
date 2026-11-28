# Handover: NZ-roadtrip self-hosted (agent 1 to agent 2)

The GitHub-API storage is gone. A single zero-dependency Node.js process (`server.js`) serves the
static site and stores `notes.json`, `route.json`, `suggestions.json` and `places.json` in a data directory. Your job is to put it in
Docker on the NAS behind Tailscale.

## Run

```sh
node server.js          # or: npm start   (no npm install needed: there are zero dependencies)
npm test                # smoke test: spawns the server on a random port with a temp DATA_DIR
```

- **Node version:** >= 20 (uses global `fetch`, `AbortSignal.timeout`). Tested on Node 26.2 on
  Windows. Recommended image: `node:22-alpine` (or any LTS >= 20). No native modules, no build step.
- **Run as a non-root user** is fine (`USER node`), as long as `DATA_DIR` is writable by that user.

## Environment variables

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data-store` (relative to `server.js`) | Live data. **Set to `/data` in the container and mount a volume there.** |
| `SEED_DIR` | `./data` (relative to `server.js`) | Where first-start seed files come from (the repo's `data/`) |
| `BACKUP_KEEP` | `30` | Number of backups kept per document |

Relative paths are resolved against the directory of `server.js`, not the CWD.

**Port note:** on my Windows test machine SABnzbd already listens on 127.0.0.1:8080. NASes often
run SABnzbd (or other things) on 8080 too, so check for a clash and map a different host port if
needed.

## DATA_DIR layout (persist this whole directory as a volume)

```
/data
  notes.json            live notes: campings, links/reels, stop notes, day plans (_days)
  route.json            live route (stops, dates, activities, coords)
  suggestions.json      researched ideas per stop (filled by agent 3 via the import endpoint)
  places.json           background info per stop (photos, history, weather, practical)
  backups/
    notes-2026-11-28T14-19-10-204Z-004.json   copy of the previous version before each save
    route-...json                              (newest BACKUP_KEEP kept per doc)
```

- On start, any missing `notes.json` / `route.json` / `suggestions.json` / `places.json` is copied from `SEED_DIR` (`data/suggestions.json` and `data/places.json` are `{}`). Files that already
  exist are **never overwritten**, so rebuilding the image does not reset data.
- Writes are atomic: temp file in the same dir, fsync, rename. On Linux the dir is fsynced too.
  Temp files are named `*.tmp-<pid>-<rand>`; leftovers can only appear after a hard crash and can be
  deleted.
- Only one process should write a given `DATA_DIR`. The lock is in-process, so **do not run more
  than one replica**.

## HTTP API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `200 {"status":"ok",...}`, or `503` if a doc is unreadable or DATA_DIR isn't writable. Use for the Docker HEALTHCHECK. |
| GET/HEAD | `/api/notes`, `/api/route`, `/api/suggestions`, `/api/places` | Raw JSON doc. `ETag` header (sha1 of content). Supports `If-None-Match` (304). |
| PUT | `/api/notes`, `/api/route`, `/api/suggestions`, `/api/places` | Full doc body. **`If-Match: <etag>` required** (`428` without it; `If-Match: *` forces). `200 {"ok":true,"etag":...}`; `412 {"error":"conflict","etag","data"}` if someone saved in between (the client re-applies its change on `data` and retries); `422` for an invalid doc, `400` for bad JSON, `413` over 2 MB. |
| POST | `/api/suggestions/import` | Bulk merge. No If-Match needed (merged server-side under the lock). See "Suggestions" below. |
| POST | `/api/route/undo` | Undo the last route save (`If-Match` required). See "Reis beheren" below. |
| POST | `/api/places/import` | Replace per stop id. See "Places" below. |
| GET | `/api/resolve?url=` | Follows redirects of `instagram.com/share/...` links to find the real `/reel/<id>`. Only instagram.com / instagr.am are allowed (SSRF guard). **Needs outbound HTTPS from the container.** Optional: if it fails, the reel is stored as a plain link. |
| GET | `/data/notes.json`, `/data/route.json`, `/data/suggestions.json`, `/data/places.json` | Aliases of the live docs (for the static fallback path). |
| GET | `/`, `/share`, `/index.html`, `/sw.js`, `/manifest.webmanifest`, `/assets/*`, `/icons/*` | Static files. Everything else is 404 (allowlist), so `server.js`, `.git`, `data-store`, docs etc. are never served. `/share` serves `index.html` (PWA share target). |

There is no auth by design: Tailscale is the access boundary. Do not expose the port to the LAN
or internet without putting auth in front. Cross-origin writes are blocked because the server sends
no CORS headers and `PUT` with `If-Match` always needs a preflight.

Static files are sent with `Cache-Control: no-cache` + ETag; the service worker handles offline.
SIGTERM/SIGINT close the server gracefully (fine for `docker stop`). Logs go to stdout (one line per
save, plus errors).

## HTTPS is needed for the PWA parts

Service worker (offline), "add to home screen" with share target, and the clipboard *Plakken*
button only work in a **secure context**: HTTPS, or `localhost`. Plain `http://nas:8080` over
Tailscale works for viewing and editing, but **not** offline or share-from-Instagram.
Recommended: `tailscale serve --bg --https=443 http://127.0.0.1:<port>` on the NAS (or a Tailscale
sidecar container), which gives `https://<machine>.<tailnet>.ts.net` with a valid certificate.
Serve the app at the root of a host; it uses relative URLs, so a sub-path should also work, but
that is untested.

## What the container needs

- Files: `server.js`, `package.json`, `index.html`, `manifest.webmanifest`, `sw.js`, `assets/`
  (incl. `assets/vendor/leaflet`), `icons/`, `data/` (seed). Not needed: `.git`, `test/`, `*.md`.
  Suggested `.dockerignore`: `.git`, `data-store`, `node_modules`, `test`, `*.md`.
- Volume at `DATA_DIR` (e.g. `/data`).
- Outbound internet for browsers (not the server): OSM tiles, Google Fonts, Instagram/YouTube
  embeds. Server outbound only for `/api/resolve` (optional).
- Healthcheck example (alpine has wget):
  `HEALTHCHECK CMD wget -qO- http://127.0.0.1:${PORT:-8080}/api/health || exit 1`

## Data model (for reference)

- `route.json`: `{ title, year, islands:{zuid,noord}, ferry:{date,name,info,from,to}, stops:[{ id, island, name, from, to, nights, arrive?, sleep?, lat, lng, activities:[{id,name,lat,lng,tip}] }] }`.
  Days are derived in the frontend: each date from the first `from` to the last `to`.
- `notes.json`: `{ "<stopId>": { notes, links:[{id,url,kind?,title,tag?,day? ("<stopId>@<n>"),added}], campings:[{id,name,url,note,status: idee|favoriet|geboekt,lat?,lng?,added,by?}] }, "_days": { "<stopId>@<n>": { items:[{id,text,ref?,sugg?,time?,done}], note } } }` (n = day within the stop; old files used "YYYY-MM-DD" and are migrated, see "Reis beheren").
  `_days` is a reserved key, so stop ids must not start with `_`. `ref` points to a route activity id.

## Suggestions (ideas from the web, for agent 3)

`DATA_DIR/suggestions.json` is keyed by route stop `id`: `christchurch`, `tekapo`, `mount-cook`,
`dunedin`, `curio-bay`, `cascade-creek`, `te-anau`, `queenstown`, `wanaka`, `franz-josef`, `punakaiki`,
`marahau`, `picton`, `wellington`, `tongariro`, `taupo`, `rotorua`, `hahei`, `whangarei-heads`,
`auckland` (always check the live `GET /api/route`). The value is a list of items:

```json
{
  "dunedin": [
    {
      "id": "dun-sandfly",
      "type": "walk",
      "title": "Sandfly Bay",
      "description": "Zandduinen afdalen naar een baai met zeeleeuwen; 's avonds kans op pinguïns.",
      "why": "Staat op bijna elke lijst van de Otago Peninsula.",
      "links": [
        { "url": "https://www.reddit.com/r/newzealand/...", "kind": "reddit", "title": "Tips" },
        { "url": "https://www.tiktok.com/@user/video/7234567890123456789", "kind": "tiktok", "title": "Afdaling" }
      ],
      "source_count": 4,
      "tags": ["natuur", "gratis"],
      "status": "nieuw"
    }
  ]
}
```

| Field | Required | Rules |
|---|---|---|
| `id` | yes | String (max 120), unique within the stop, **stable across imports** (it is the merge key). Suggested form: `<stopId>-<slug>`. |
| `type` | yes | `activity` / `food` / `viewpoint` / `walk` / `tip` / `camp` |
| `title` | yes | Non-empty string |
| `description` | no | Dutch, 1–2 sentences |
| `why` | no | String or null |
| `links` | no | List of `{url, kind, title}`. `url` must be http(s). `kind` = `blog` / `reddit` / `instagram` / `tiktok` / `youtube` / `official` / `other` (default `other`). |
| `source_count` | no | Number |
| `tags` | no | List of strings |
| `status` | no | `nieuw` / `bewaard` / `verborgen`. Owned by the user; the default on import is `nieuw`. |

**Import:** `POST /api/suggestions/import`, body `{ "stops": { "<stopId>": [items] } }` (or just
`{ "<stopId>": [items] }`).
- All items are validated first. One invalid item rejects the whole request with `422` and a message naming the stop and item.
- Merge is per stop and item `id`:
  - A new id is appended, with status `nieuw` unless one is given.
  - An existing id gets its content fields overwritten, but **the stored `status` is always kept**, so the user's bewaard/verborgen survives re-imports.
  - Items missing from the import are **never deleted**. To remove one, use PUT on the whole doc (GET first for the ETag).
- Stop ids that are not in route.json are skipped and reported in `skippedStops`.
- Response: `{"ok":true,"etag":"…","added":n,"updated":n,"unchanged":n,"skippedStops":[…]}`. A backup is written only when something changed. Re-running the same import is a no-op.

```sh
curl -X POST -H 'Content-Type: application/json' --data-binary @ideas.json http://<host>:<port>/api/suggestions/import
```

**In the UI:** every stop page and the arrival day of each stop show an indigo "Ideeën" section,
visually separate from the owner's own notes. It shows the first 4 items with saved ones on top,
plus "Toon alle N".
- **+ Planning** (day page; on a stop page it's a day picker) copies the idea into that day's plan (notes `_days` item `{text, sugg:{stop,id}}`; the plan shows the description) and marks it `bewaard`.
- **Bewaar** toggles `bewaard`. For `type: "camp"` it also adds the camping to the stop's campings (status idee, `by: "idee"`).
- **Verberg** sets `verborgen`. A "N verborgen tonen" link can restore it.

Instagram, TikTok (`/@user/video/<id>`) and YouTube links play inline on tap. Every other link
kind is a chip that opens in a new tab, which is also the fallback when an embed fails.

## Places (background info per stop)

`DATA_DIR/places.json` (seed `data/places.json` = `{}`) is keyed by route stop `id`. Every field is
optional. The app only reads it; nothing in the UI writes it.

```json
{
  "dunedin": {
    "tagline": "Schotse stad aan de rand van de wildernis",
    "maori_name": "Ōtepoti",
    "maori_meaning": "Plek aan het eind van de baai",
    "intro": "1 short paragraph",
    "history": "Paragraphs separated by a blank line (\n\n)",
    "facts": [{ "label": "Inwoners", "value": "± 135.000" }],
    "weather_march": { "day": "19 °C", "night": "10 °C", "rain": "8 dagen", "sunset": "± 20:00", "note": "…" },
    "practical": [{ "label": "Supermarkt", "value": "Countdown, 309 Cumberland St" }],
    "local_tips": ["…"],
    "food": ["…"],
    "photos": [{ "url": "https://upload.wikimedia.org/…jpg", "page": "https://commons.wikimedia.org/wiki/File:…", "credit": "Naam", "license": "CC BY-SA 4.0", "caption": "…" }],
    "sources": [{ "url": "https://…", "title": "…" }]
  }
}
```

**Validation** (on both PUT and import; a failure returns 422 with the exact path, e.g. `places["dunedin"].photos[0].url moet een https link zijn`):
- **Text:** must be a string. Max lengths: `intro`/`history` 6000, `maori_meaning`, list items and values 1000, everything else 300.
- **Lists:** at most 40 items each.
- **Links:** `photos[].url`, `photos[].page` (if set) and `sources[].url` must be `https://`.

**Import:** `POST /api/places/import` with `{ "stops": { "<stopId>": {…} } }` or the bare map.
- The whole object of each listed stop is **replaced**; stops not listed are left alone.
- Unknown stop ids are skipped and reported. Running the same import twice changes nothing; a backup is written only when something changed.
- Response: `{"ok":true,"etag","added","replaced","unchanged","skippedStops":[…]}`.
- Also: `GET`/`PUT /api/places` (ETag/If-Match as usual), the static alias `/data/places.json`, and `docs.places` in `/api/health`.

**In the UI:** an "Over deze plek" section sits directly under the header of every stop page and of
the arrival day.
- It holds: a swipeable photo gallery (up to 8, with credit and licence linked to `page`), tagline, Māori name and meaning, intro, a collapsible "Geschiedenis", a facts grid, a "Weer in maart" card, a "Praktisch voor de camper" list, local tips, food, and sources as small links.
- On the day page only the photo, tagline and intro show; the rest sits behind "Meer over <stop>" so the planning stays near the top.
- Stops with no info show nothing.
- The first photo is also a small thumbnail in the stops list and the day timeline.
- **Photo sizes:** Wikimedia URLs (original or `/thumb/`) are rewritten to a 960px version for the hero and 120px for thumbnails. If that fails, the app falls back to the original. If the original fails too, the photo is hidden and the counter adjusts. Other hosts are loaded as given, so prefer Wikimedia or other reasonably sized images.
- **Offline:** the service worker caches photos as you view them (`nzr-photos`, max 120, stale-while-revalidate). Cache version is `v6`, assets `?v=6`.

## Reis beheren (trip admin) and how data stays attached

Open it with the pencil/"Beheren" button in the header (`#beheren`). There is no auth (Tailscale only).
Everything happens in a **draft** of `route.json`. Nothing is sent until "Bekijk en opslaan".
- **Stops:**
  - Add at the end, insert between two stops, delete, reorder with ↑/↓, and change nights with −/+.
  - Edit name, island, sleep spot, `arrive` (drive-time text) and coordinates: type them, tap "Kies op kaart", or drag the marker of the stop being edited.
  - Activities can be added (with name), renamed, given a tip, placed on the map (⌖), reordered and deleted.
- **Dates are always derived:** `from` of stop 1 = trip start date (editable), `to = from + nights`, and the next stop starts on the previous `to`. End date, total nights and stop count are in the sticky bar at the bottom.
- **Ferry:** `ferry.date` is set automatically to the `from` of the first stop after the single island change. With no island change, or more than one, the date is left as it was and the admin view and preview show a warning.
- **Preview before saving:** a list of changes, e.g. "Nieuwe stop", "Verwijderd", "Christchurch: 2 → 3 nachten", "10 stops schuiven 1 dag op", "Einddatum", "Ferry". It also shows warnings: data attached to deleted stops, day plans or reels that fall outside the new nights, and a ferry that doesn't fit.
- **Saving:** `PUT /api/route` with `If-Match`. On 412 (changed on another device) the user can choose "Toch mijn versie opslaan" (`If-Match: *`). While the admin view is open, a route change from another device shows a banner instead of silently replacing the draft.
- **Adding a place:** search uses OpenStreetMap Nominatim from the browser (`countrycodes=nz`, `accept-language=nl`, limit 6).
  - Per the Nominatim usage policy it runs **only on submit, never as-you-type**. It is rate-limited to at most 1 request per 1.1 s and results are cached per query.
  - You can also tap the map. The island is guessed from the coordinates and can be changed.
- **Stop ids:** new ids are a slug of the name (diacritics stripped, `a-z0-9-`, max 40). They are made unique against current stops, deleted stops and the saved route, so a new stop never inherits orphaned data. Existing ids are never changed (renaming only changes `name`).

**Day-plan keys (migration).** `notes._days` and reel `links[].day` used to be keyed by **date**, so shifting
dates would have detached them.
- They are now keyed by **`<stopId>@<n>`**, where `n` is the 0-based day within the stop (`0..nights-1`; the last stop also has `@<nights>` for the departure day).
- The server migrates old date keys to this format **once at startup** (with a notes backup first) and also on every notes `PUT` (in case an old cached client sends date keys). It uses the route as it is at that moment.
- Date keys that fall outside the route are left untouched. The client can still read old date keys and moves them to the new key when it writes.
- Effect: inserting, reordering or extending stops moves a stop's plans along with it. Shortening a stop hides plans of the dropped days, but **does not delete them**; extending again brings them back.

**Deleted stops.** Deleting moves the stop object into `route.deleted[]` (with `deletedAt`, `deletedIndex`).
- Notes, reels, campings, day plans, suggestions and places stay keyed by its id.
- "Verwijderde stops" in the admin view restores the stop at its old position, with all data.
- The server requires ids to be unique across `stops` **and** `deleted`.

**Undo.** `POST /api/route/undo` (header `If-Match: <current etag>`, required; 412 if someone saved in between)
puts back the newest route backup that differs from the current version.
- It makes a backup itself first, so pressing undo twice redoes the change.
- The UI button is "Laatste opslag ongedaan maken". Route undo does not touch notes; that is not needed, because notes are keyed by stop id and day index.

**Stricter route validation (PUT, undo):**
- ids match `^[a-z0-9][a-z0-9-]{0,60}# Handover: NZ-roadtrip self-hosted (agent 1 to agent 2)

The GitHub-API storage is gone. A single zero-dependency Node.js process (`server.js`) serves the
static site and stores `notes.json`, `route.json`, `suggestions.json` and `places.json` in a data directory. Your job is to put it in
Docker on the NAS behind Tailscale.

## Run

```sh
node server.js          # or: npm start   (no npm install needed: there are zero dependencies)
npm test                # smoke test: spawns the server on a random port with a temp DATA_DIR
```

- **Node version:** >= 20 (uses global `fetch`, `AbortSignal.timeout`). Tested on Node 26.2 on
  Windows. Recommended image: `node:22-alpine` (or any LTS >= 20). No native modules, no build step.
- **Run as a non-root user** is fine (`USER node`), as long as `DATA_DIR` is writable by that user.

## Environment variables

| Var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Listen port |
| `HOST` | `0.0.0.0` | Bind address |
| `DATA_DIR` | `./data-store` (relative to `server.js`) | Live data. **Set to `/data` in the container and mount a volume there.** |
| `SEED_DIR` | `./data` (relative to `server.js`) | Where first-start seed files come from (the repo's `data/`) |
| `BACKUP_KEEP` | `30` | Number of backups kept per document |

Relative paths are resolved against the directory of `server.js`, not the CWD.

**Port note:** on my Windows test machine SABnzbd already listens on 127.0.0.1:8080. NASes often
run SABnzbd (or other things) on 8080 too, so check for a clash and map a different host port if
needed.

## DATA_DIR layout (persist this whole directory as a volume)

```
/data
  notes.json            live notes: campings, links/reels, stop notes, day plans (_days)
  route.json            live route (stops, dates, activities, coords)
  suggestions.json      researched ideas per stop (filled by agent 3 via the import endpoint)
  places.json           background info per stop (photos, history, weather, practical)
  backups/
    notes-2026-11-28T14-19-10-204Z-004.json   copy of the previous version before each save
    route-...json                              (newest BACKUP_KEEP kept per doc)
```

- On start, any missing `notes.json` / `route.json` / `suggestions.json` / `places.json` is copied from `SEED_DIR` (`data/suggestions.json` and `data/places.json` are `{}`). Files that already
  exist are **never overwritten**, so rebuilding the image does not reset data.
- Writes are atomic: temp file in the same dir, fsync, rename. On Linux the dir is fsynced too.
  Temp files are named `*.tmp-<pid>-<rand>`; leftovers can only appear after a hard crash and can be
  deleted.
- Only one process should write a given `DATA_DIR`. The lock is in-process, so **do not run more
  than one replica**.

## HTTP API

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `200 {"status":"ok",...}`, or `503` if a doc is unreadable or DATA_DIR isn't writable. Use for the Docker HEALTHCHECK. |
| GET/HEAD | `/api/notes`, `/api/route`, `/api/suggestions`, `/api/places` | Raw JSON doc. `ETag` header (sha1 of content). Supports `If-None-Match` (304). |
| PUT | `/api/notes`, `/api/route`, `/api/suggestions`, `/api/places` | Full doc body. **`If-Match: <etag>` required** (`428` without it; `If-Match: *` forces). `200 {"ok":true,"etag":...}`; `412 {"error":"conflict","etag","data"}` if someone saved in between (the client re-applies its change on `data` and retries); `422` for an invalid doc, `400` for bad JSON, `413` over 2 MB. |
| POST | `/api/suggestions/import` | Bulk merge. No If-Match needed (merged server-side under the lock). See "Suggestions" below. |
| POST | `/api/route/undo` | Undo the last route save (`If-Match` required). See "Reis beheren" below. |
| POST | `/api/places/import` | Replace per stop id. See "Places" below. |
| GET | `/api/resolve?url=` | Follows redirects of `instagram.com/share/...` links to find the real `/reel/<id>`. Only instagram.com / instagr.am are allowed (SSRF guard). **Needs outbound HTTPS from the container.** Optional: if it fails, the reel is stored as a plain link. |
| GET | `/data/notes.json`, `/data/route.json`, `/data/suggestions.json`, `/data/places.json` | Aliases of the live docs (for the static fallback path). |
| GET | `/`, `/share`, `/index.html`, `/sw.js`, `/manifest.webmanifest`, `/assets/*`, `/icons/*` | Static files. Everything else is 404 (allowlist), so `server.js`, `.git`, `data-store`, docs etc. are never served. `/share` serves `index.html` (PWA share target). |

There is no auth by design: Tailscale is the access boundary. Do not expose the port to the LAN
or internet without putting auth in front. Cross-origin writes are blocked because the server sends
no CORS headers and `PUT` with `If-Match` always needs a preflight.

Static files are sent with `Cache-Control: no-cache` + ETag; the service worker handles offline.
SIGTERM/SIGINT close the server gracefully (fine for `docker stop`). Logs go to stdout (one line per
save, plus errors).

## HTTPS is needed for the PWA parts

Service worker (offline), "add to home screen" with share target, and the clipboard *Plakken*
button only work in a **secure context**: HTTPS, or `localhost`. Plain `http://nas:8080` over
Tailscale works for viewing and editing, but **not** offline or share-from-Instagram.
Recommended: `tailscale serve --bg --https=443 http://127.0.0.1:<port>` on the NAS (or a Tailscale
sidecar container), which gives `https://<machine>.<tailnet>.ts.net` with a valid certificate.
Serve the app at the root of a host; it uses relative URLs, so a sub-path should also work, but
that is untested.

## What the container needs

- Files: `server.js`, `package.json`, `index.html`, `manifest.webmanifest`, `sw.js`, `assets/`
  (incl. `assets/vendor/leaflet`), `icons/`, `data/` (seed). Not needed: `.git`, `test/`, `*.md`.
  Suggested `.dockerignore`: `.git`, `data-store`, `node_modules`, `test`, `*.md`.
- Volume at `DATA_DIR` (e.g. `/data`).
- Outbound internet for browsers (not the server): OSM tiles, Google Fonts, Instagram/YouTube
  embeds. Server outbound only for `/api/resolve` (optional).
- Healthcheck example (alpine has wget):
  `HEALTHCHECK CMD wget -qO- http://127.0.0.1:${PORT:-8080}/api/health || exit 1`

## Data model (for reference)

- `route.json`: `{ title, year, islands:{zuid,noord}, ferry:{date,name,info,from,to}, stops:[{ id, island, name, from, to, nights, arrive?, sleep?, lat, lng, activities:[{id,name,lat,lng,tip}] }] }`.
  Days are derived in the frontend: each date from the first `from` to the last `to`.
- `notes.json`: `{ "<stopId>": { notes, links:[{id,url,kind?,title,tag?,day?,added}], campings:[{id,name,url,note,status: idee|favoriet|geboekt,lat?,lng?,added,by?}] }, "_days": { "YYYY-MM-DD": { items:[{id,text,ref?,time?,done}], note } } }`.
  `_days` is a reserved key, so stop ids must not start with `_`. `ref` points to a route activity id.

## Suggestions (ideas from the web, for agent 3)

`DATA_DIR/suggestions.json` is keyed by route stop `id`: `christchurch`, `tekapo`, `mount-cook`,
`dunedin`, `curio-bay`, `cascade-creek`, `te-anau`, `queenstown`, `wanaka`, `franz-josef`, `punakaiki`,
`marahau`, `picton`, `wellington`, `tongariro`, `taupo`, `rotorua`, `hahei`, `whangarei-heads`,
`auckland` (always check the live `GET /api/route`). The value is a list of items:

```json
{
  "dunedin": [
    {
      "id": "dun-sandfly",
      "type": "walk",
      "title": "Sandfly Bay",
      "description": "Zandduinen afdalen naar een baai met zeeleeuwen; 's avonds kans op pinguïns.",
      "why": "Staat op bijna elke lijst van de Otago Peninsula.",
      "links": [
        { "url": "https://www.reddit.com/r/newzealand/...", "kind": "reddit", "title": "Tips" },
        { "url": "https://www.tiktok.com/@user/video/7234567890123456789", "kind": "tiktok", "title": "Afdaling" }
      ],
      "source_count": 4,
      "tags": ["natuur", "gratis"],
      "status": "nieuw"
    }
  ]
}
```

| Field | Required | Rules |
|---|---|---|
| `id` | yes | String (max 120), unique within the stop, **stable across imports** (it is the merge key). Suggested form: `<stopId>-<slug>`. |
| `type` | yes | `activity` / `food` / `viewpoint` / `walk` / `tip` / `camp` |
| `title` | yes | Non-empty string |
| `description` | no | Dutch, 1–2 sentences |
| `why` | no | String or null |
| `links` | no | List of `{url, kind, title}`. `url` must be http(s). `kind` = `blog` / `reddit` / `instagram` / `tiktok` / `youtube` / `official` / `other` (default `other`). |
| `source_count` | no | Number |
| `tags` | no | List of strings |
| `status` | no | `nieuw` / `bewaard` / `verborgen`. Owned by the user; the default on import is `nieuw`. |

**Import:** `POST /api/suggestions/import`, body `{ "stops": { "<stopId>": [items] } }` (or just
`{ "<stopId>": [items] }`).
- All items are validated first. One invalid item rejects the whole request with `422` and a message naming the stop and item.
- Merge is per stop and item `id`:
  - A new id is appended, with status `nieuw` unless one is given.
  - An existing id gets its content fields overwritten, but **the stored `status` is always kept**, so the user's bewaard/verborgen survives re-imports.
  - Items missing from the import are **never deleted**. To remove one, use PUT on the whole doc (GET first for the ETag).
- Stop ids that are not in route.json are skipped and reported in `skippedStops`.
- Response: `{"ok":true,"etag":"…","added":n,"updated":n,"unchanged":n,"skippedStops":[…]}`. A backup is written only when something changed. Re-running the same import is a no-op.

```sh
curl -X POST -H 'Content-Type: application/json' --data-binary @ideas.json http://<host>:<port>/api/suggestions/import
```

**In the UI:** every stop page and the arrival day of each stop show an indigo "Ideeën" section,
visually separate from the owner's own notes. It shows the first 4 items with saved ones on top,
plus "Toon alle N".
- **+ Planning** (day page; on a stop page it's a day picker) copies the idea into that day's plan (notes `_days` item `{text, sugg:{stop,id}}`; the plan shows the description) and marks it `bewaard`.
- **Bewaar** toggles `bewaard`. For `type: "camp"` it also adds the camping to the stop's campings (status idee, `by: "idee"`).
- **Verberg** sets `verborgen`. A "N verborgen tonen" link can restore it.

Instagram, TikTok (`/@user/video/<id>`) and YouTube links play inline on tap. Every other link
kind is a chip that opens in a new tab, which is also the fallback when an embed fails.

## Places (background info per stop)

`DATA_DIR/places.json` (seed `data/places.json` = `{}`) is keyed by route stop `id`. Every field is
optional. The app only reads it; nothing in the UI writes it.

```json
{
  "dunedin": {
    "tagline": "Schotse stad aan de rand van de wildernis",
    "maori_name": "Ōtepoti",
    "maori_meaning": "Plek aan het eind van de baai",
    "intro": "1 short paragraph",
    "history": "Paragraphs separated by a blank line (\n\n)",
    "facts": [{ "label": "Inwoners", "value": "± 135.000" }],
    "weather_march": { "day": "19 °C", "night": "10 °C", "rain": "8 dagen", "sunset": "± 20:00", "note": "…" },
    "practical": [{ "label": "Supermarkt", "value": "Countdown, 309 Cumberland St" }],
    "local_tips": ["…"],
    "food": ["…"],
    "photos": [{ "url": "https://upload.wikimedia.org/…jpg", "page": "https://commons.wikimedia.org/wiki/File:…", "credit": "Naam", "license": "CC BY-SA 4.0", "caption": "…" }],
    "sources": [{ "url": "https://…", "title": "…" }]
  }
}
```

**Validation** (on both PUT and import; a failure returns 422 with the exact path, e.g. `places["dunedin"].photos[0].url moet een https link zijn`):
- **Text:** must be a string. Max lengths: `intro`/`history` 6000, `maori_meaning`, list items and values 1000, everything else 300.
- **Lists:** at most 40 items each.
- **Links:** `photos[].url`, `photos[].page` (if set) and `sources[].url` must be `https://`.

**Import:** `POST /api/places/import` with `{ "stops": { "<stopId>": {…} } }` or the bare map.
- The whole object of each listed stop is **replaced**; stops not listed are left alone.
- Unknown stop ids are skipped and reported. Running the same import twice changes nothing; a backup is written only when something changed.
- Response: `{"ok":true,"etag","added","replaced","unchanged","skippedStops":[…]}`.
- Also: `GET`/`PUT /api/places` (ETag/If-Match as usual), the static alias `/data/places.json`, and `docs.places` in `/api/health`.

**In the UI:** an "Over deze plek" section sits directly under the header of every stop page and of
the arrival day.
- It holds: a swipeable photo gallery (up to 8, with credit and licence linked to `page`), tagline, Māori name and meaning, intro, a collapsible "Geschiedenis", a facts grid, a "Weer in maart" card, a "Praktisch voor de camper" list, local tips, food, and sources as small links.
- On the day page only the photo, tagline and intro show; the rest sits behind "Meer over <stop>" so the planning stays near the top.
- Stops with no info show nothing.
- The first photo is also a small thumbnail in the stops list and the day timeline.
- **Photo sizes:** Wikimedia URLs (original or `/thumb/`) are rewritten to a 960px version for the hero and 120px for thumbnails. If that fails, the app falls back to the original. If the original fails too, the photo is hidden and the counter adjusts. Other hosts are loaded as given, so prefer Wikimedia or other reasonably sized images.
- **Offline:** the service worker caches photos as you view them (`nzr-photos`, max 120, stale-while-revalidate). Cache version is `v6`, assets `?v=6`.

 and are unique in `stops` + `deleted`.
- `name` is required (max 120). `island` must be a key of `islands`.
- `nights` is an integer from 1 to 60, `to === from + nights`, and every stop starts on the previous `to`.
- Stop and activity coordinates must be inside NZ (lat −48…−34, lng 165…179). Activity ids are unique across the route.
- `arrive`/`sleep` are strings (max 300). `ferry.date` is `YYYY-MM-DD`.

**Line endings.** `.gitattributes` forces LF (`* text=auto eol=lf`, `*.sh text eol=lf`, images/fonts binary).
Index and working tree were already LF at the time; after committing, other clones may need
`git add --renormalize .` once.

## Release / cache busting

When you change `assets/app.js` or `assets/style.css`, bump `?v=N` (currently 8) in `index.html` **and** in the
`PRECACHE` list in `sw.js`, plus `VERSION` in `sw.js`. Clients pick up the new version on the next
load (the HTML is network-first) and get a "Nieuwe versie" toast.

## Known limitations / open issues

1. **Offline edits are not queued.** Offline the app is read-only (the "Offline" pill shows and
   edit controls hide). A save that fails mid-way shows an error; typed form text is kept.
2. **Instagram/TikTok embeds**: TikTok uses `https://www.tiktok.com/embed/v2/<id>` (only for `/@user/video/<id>` URLs; vm.tiktok.com short links stay link chips). Instagram uses `https://www.instagram.com/p/<id>/embed/` iframes, loaded only after
   tapping "Bekijk hier". Instagram can block or change this at any time. The card always keeps an
   "Open in Instagram" link. There are no real thumbnails for Instagram (that would need the Meta
   oEmbed API with a token); YouTube does get thumbnails.
3. **The share target only works on Android/Chrome**, with the PWA installed and served over
   HTTPS. iOS has no Web Share Target, so users copy the link and paste it.
4. **Drive distance is straight-line** ("± N km hemelsbreed") plus the free-text `arrive` field
   from route.json. There is no routing API. A "Route in Google Maps" link gives the real route.
5. **No auth**, by design (Tailscale). Anyone on the tailnet who can reach the port can edit.
6. **Whole-document PUT** with optimistic concurrency. Notes and suggestions are separate documents, so status taps in the UI and agent 3 imports do not overwrite each other (imports are merged under the server lock; a UI PUT that races an import gets 412 and the client re-applies). Fine for 2 phones and about 10–50 KB of data.
   Conflicts are merged client-side by re-applying the operation on the latest version.
7. **Route editing** works through the API (`PUT /api/route`) but there is no UI for it. Changing a
   stop `id` orphans its notes.
8. The **GitHub Pages copy** (if this code is ever pushed) becomes read-only: there is no API, so it
   falls back to `data/*.json`. Data in the NAS volume is **not** synced back to git. Back up the
   volume (e.g. NAS snapshot), not just the repo.
9. Leaflet 1.9.4 is vendored in `assets/vendor/leaflet` (SRI hashes verified identical to unpkg).
   Google Fonts still load from Google, with system font fallback offline.
10. **Place photos** load from third-party hosts (Wikimedia). Cross-origin photos are cached as opaque responses, which browsers count at a padded size against storage quota; the 120-photo cap keeps this bounded. A broken photo URL can get cached too, until the cap pushes it out.
11. Map tiles come straight from tile.openstreetmap.org. The SW caches up to 1500 viewed tiles.
    Heavy use should respect the OSM tile policy.
