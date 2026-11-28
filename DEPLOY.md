# NZ-roadtrip op de Ugreen NAS

De site draait als Docker-container `nz-roadtrip` op de NAS (DXP2800, `192.168.1.101`).
Eén container, één datamap. Er is geen login: Tailscale is de toegangsgrens.

## Adressen

| Waar | Adres | Werkt |
|---|---|---|
| Thuis (LAN) | http://192.168.1.101:8095/ | ja, alleen bekijken en bewerken |
| Overal via Tailscale | http://ugreen-nas.tail863860.ts.net:8095/ of http://100.125.93.84:8095/ | ja, alleen bekijken en bewerken |
| HTTPS via Tailscale (nodig voor app/offline/delen) | https://ugreen-nas.tail863860.ts.net:8443/ | **nog niet**, zie "HTTPS aanzetten" |
| Gezondheid | `…/api/health` | geeft JSON met `"status":"ok"` |

Offline gebruik, *App installeren*, delen vanuit Instagram en de knop *Plakken* werken alleen
over HTTPS. Via `http://` kun je wel alles bekijken en bewerken.

## Wat staat waar op de NAS

```
/volume1/docker/nz-roadtrip/
  app/                  broncode + Dockerfile + docker-compose.yml (wordt bij elke deploy vervangen)
  data/                 DE ECHTE DATA (in de container: /data) - wordt nooit door deploy aangeraakt
    notes.json          notities, campings, reels, dagplanning
    route.json          de route
    suggestions.json    ideeën
    backups/            vorige versies, de nieuwste 30 per bestand
```

- De container draait als gebruiker **UID 1002 / GID 100** (= `ant` / `users` op de NAS), dus alle
  bestanden in `data/` zijn van `ant` en via SSH of Bestandsbeheer gewoon te lezen en te kopiëren.
  Andere UID nodig? Pas `APP_UID`/`APP_GID` aan in `docker-compose.yml` en deploy opnieuw.
- Bij de eerste start vult de server `data/` met de startversie uit de repository (`data/*.json`).
  Bestaande bestanden worden nooit overschreven; opnieuw bouwen of deployen reset dus niets.
- Maak ook een back-up of snapshot van `/volume1/docker/nz-roadtrip/data` met de NAS zelf: de
  data staat alleen daar, niet in git.

## Opnieuw deployen (na een wijziging in de code)

Op deze pc, in Git Bash, in de projectmap:

```sh
./deploy.sh
```

Dat doet: broncode inpakken (zonder `.git`, `test`, `node_modules`, `data-store`), naar
`/volume1/docker/nz-roadtrip/app` kopiëren, `docker compose up -d --build` op de NAS, wachten tot
de container *healthy* is en de status en health-JSON tonen. Duurt ongeveer een minuut. Nodig:
SSH-sleutel voor `ant@192.168.1.101` (staat al in `~/.ssh/id_ed25519`).

Andere NAS of poort: `NAS=ant@1.2.3.4 HOST_PORT=8095 ./deploy.sh`.

Handmatig op de NAS kan ook:

```sh
ssh ant@192.168.1.101
cd /volume1/docker/nz-roadtrip/app
docker compose up -d --build     # bouwen en (her)starten
docker compose restart           # alleen herstarten
docker compose down              # stoppen (data blijft staan)
```

## Logs en status

```sh
ssh ant@192.168.1.101 docker logs --tail 100 -f nz-roadtrip
ssh ant@192.168.1.101 docker ps --filter name=nz-roadtrip
curl http://192.168.1.101:8095/api/health
```

Logs roteren automatisch (maximaal 3 bestanden van 5 MB). Elke opslag geeft één logregel.

## Back-up terugzetten

Elke opslag bewaart eerst de vorige versie in `data/backups/`, bijvoorbeeld
`notes-2026-11-28T14-25-31-490Z-000.json` (tijd in UTC).

```sh
ssh ant@192.168.1.101
cd /volume1/docker/nz-roadtrip
ls -lt data/backups | head                       # nieuwste eerst
docker stop nz-roadtrip
cp data/notes.json data/notes.voor-restore.json  # huidige versie bewaren, voor de zekerheid
cp data/backups/notes-2026-11-28T14-25-31-490Z-000.json data/notes.json
docker start nz-roadtrip
curl -s http://127.0.0.1:8095/api/health
```

Voor `route.json` en `suggestions.json` werkt het hetzelfde. Open daarna de site opnieuw op de
telefoons; die halen vanzelf de teruggezette versie op.

## HTTPS aanzetten (eenmalig, door de eigenaar)

Tailscale draait op de NAS in de container `tailscale` (compose-project in
`/volume1/docker/tailscale`, host-netwerk, Tailscale 1.104). Die container heeft de tailnet-naam
`ugreen-nas.tail863860.ts.net`. Met `tailscale serve` krijgt de site daar een geldig HTTPS-certificaat.

Stand op 28-11-2026: **HTTPS-certificaten staan uit in de tailnet** (`CertDomains` is leeg), dus
dit kon nog niet worden ingesteld. Stappen:

1. **Tailscale admin console** → https://login.tailscale.com/admin/dns → controleer dat
   *MagicDNS* aan staat (is al zo) en klik onder *HTTPS Certificates* op **Enable HTTPS**.
   Let op: de machinenamen komen dan in het openbare Certificate Transparency-log
   (`ugreen-nas.tail863860.ts.net`); de site zelf blijft alleen via de tailnet bereikbaar.
2. Op de NAS (als `ant` mag dit, `ant` zit in de docker-groep; geen sudo nodig):

   ```sh
   ssh ant@192.168.1.101
   docker exec tailscale tailscale serve --bg --https=8443 http://127.0.0.1:8095
   docker exec tailscale tailscale serve status
   ```

   De eerste aanvraag naar het adres haalt het certificaat op (kan 10–30 seconden duren).
3. Testen: open **https://ugreen-nas.tail863860.ts.net:8443/** op een telefoon met Tailscale aan.
   Daarna op Android *App installeren* kiezen, op iPhone *Deel* → *Zet op beginscherm*.

Waarom poort 8443 en niet 443: poort 443 van de NAS wordt al gebruikt door UGOS (stuurt door naar
de beheerpagina op 9443). `--https=443` zou die op het Tailscale-adres overnemen. Wil je toch een
adres zonder poortnummer en gebruik je de UGOS-pagina niet via Tailscale op 443, dan kan
`--https=443` in stap 2.

De instelling blijft bewaard in de Tailscale-state (`/volume1/docker/tailscale/tailscale-state`),
ook na een herstart. Weer uitzetten:

```sh
docker exec tailscale tailscale serve --https=8443 off
```

Met HTTPS aan kun je de poort 8095 op het LAN dichtzetten door in `docker-compose.yml`
`"8095:8080"` te vervangen door `"127.0.0.1:8095:8080"` en opnieuw te deployen: dan is de site
alleen nog via https://ugreen-nas.tail863860.ts.net:8443/ bereikbaar (tailscale serve gebruikt
127.0.0.1). Dat is veiliger, want er is geen login.

## Bestanden voor Docker

| Bestand | Doel |
|---|---|
| `Dockerfile` | `node:22-alpine`, niet-root gebruiker (UID 1002), `DATA_DIR=/data`, HEALTHCHECK op `/api/health` |
| `.dockerignore` | houdt `.git`, `test`, `data-store`, docs en deploybestanden uit de image |
| `docker-compose.yml` | service `nz-roadtrip`, poort 8095→8080, volume `data/` → `/data`, `restart: unless-stopped`, logrotatie |
| `deploy.sh` | één commando om te (her)deployen vanaf deze pc |

Draai nooit twee containers op dezelfde datamap: de server gebruikt een lock binnen het proces.
