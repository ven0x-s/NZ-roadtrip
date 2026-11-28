# Nieuw-Zeeland per camper

Kaart, dagplanning, campings en Instagram reels voor de camperreis over het Zuidereiland en
Noordereiland, 27 februari tot 4 april 2027.

De site draait op de eigen NAS in Docker en is via Tailscale overal bereikbaar. Er is geen
GitHub sleutel meer nodig: wie de site via Tailscale kan openen, kan bewerken.

## Wat staat waar

| Bestand | Inhoud |
|---|---|
| `server.js` | Kleine server (alleen Node.js, geen dependencies): serveert de site en bewaart de data |
| `data/route.json` | Startversie van de route: stops, data, nachten, activiteiten en coördinaten |
| `data/notes.json` | Startversie van de notities, campings, reels en dagplanning |
| `data/suggestions.json` | Startversie van de ideeën van het web per stop (leeg) |
| `index.html`, `assets/`, `icons/` | De website zelf |
| `manifest.webmanifest`, `sw.js` | App op het beginscherm en offline gebruik |
| `HANDOVER.md` | Technische details voor het draaien in Docker |

Let op: `data/*.json` is alleen de **startversie**. Bij de eerste start kopieert de server die naar
de datamap (`DATA_DIR`). Daarna is de datamap de echte bron; wijzigingen in de site komen niet
terug in de repository.

## Lokaal starten

Nodig: Node.js 20 of nieuwer.

```sh
npm start            # of: node server.js
```

Open daarna http://localhost:8080. Andere poort of datamap:

```sh
PORT=8099 DATA_DIR=/pad/naar/data node server.js
```

Testen: `npm test`.

## Gebruik

- **Dagen**: per dag de datum, van waar naar waar, rijtijd, slaapplek, planning, reels en
  notities. Activiteiten uit de route kun je met één tik inplannen, zelf iets toevoegen (met
  tijd), verplaatsen met de pijltjes en afvinken.
- **Vandaag**: de knop bovenaan opent de dag van vandaag (Nieuw-Zeelandse tijd). Tijdens de reis
  opent de app daar vanzelf.
- **Ideeën**: per stop (en op de aankomstdag) tips uit blogs, Reddit en reissites, met links,
  reels, TikToks en YouTube video's, in een eigen paarse blok, los van je eigen notities. Tik
  **+ Planning** om het in de dag te zetten, **Bewaar** om het te onthouden (een camping komt dan
  bij de campings) of **Verberg** als het niets is. Nieuwe ideeën komen binnen via
  `POST /api/suggestions/import` (zie `HANDOVER.md`); wat je bewaard of verborgen hebt blijft staan.
- **Stops**: campings (idee, favoriet, geboekt), activiteiten, reels en notities per stop.
- **Reel toevoegen**: tik op **+ Reel**, plak de link (of gebruik *Plakken*) en kies de dag.
  Links met `?igsh=`, `/reels/`, `/p/` en deellinks worden vanzelf opgeschoond.
- **Delen vanuit Instagram (Android)**: zet de site op het beginscherm (*App installeren*). Daarna
  staat *NZ camper* in het deelmenu van Instagram. Op de iPhone: *Link kopiëren* in Instagram
  en plakken in de app.
- **Offline**: alles wat je eerder hebt geopend blijft leesbaar zonder bereik, ook kaartdelen die
  je al hebt bekeken. Bewerken kan weer zodra er verbinding is.
- Bewerken twee telefoons tegelijk, dan worden de wijzigingen samengevoegd; er gaat niets
  ongemerkt verloren.

## Back-ups

Bij elke wijziging bewaart de server de vorige versie in `DATA_DIR/backups/` (standaard de
laatste 30 per bestand). Terugzetten: stop de server, kopieer een back-up over
`DATA_DIR/notes.json` en start opnieuw.

## Reis beheren

Tik bovenaan op het potlood (**Beheren**). Daar kun je:

- stops toevoegen (aan het eind of tussen twee stops), verwijderen en met ↑/↓ verplaatsen;
- per stop met − en + nachten eraf of erbij doen;
- naam, eiland, slaapplek, rijtijd, locatie en activiteiten aanpassen;
- een nieuwe plek zoeken (via OpenStreetMap, alleen in Nieuw-Zeeland) of op de kaart aantikken;
  de stip van de stop die je bewerkt kun je ook verslepen;
- de startdatum veranderen.

Alle data rekenen automatisch door, ook de ferry. Onderin zie je meteen de nieuwe einddatum en het
aantal nachten. Er gaat pas iets naar de server bij **Bekijk en opslaan**: je ziet eerst wat er
verandert, bijvoorbeeld "3 stops schuiven 1 dag op". Dagplanningen, reels, notities en ideeën blijven
aan hun stop hangen, ook als die verschuift. Een verwijderde stop staat onder **Verwijderde stops**
en komt met alles erop en eraan terug als je hem terugzet. Met **Laatste opslag ongedaan maken** zet
je de route terug naar hoe hij was.

## Route aanpassen

Het makkelijkst via **Reis beheren** hierboven. Met de hand kan ook: pas `route.json` in de datamap aan (of stuur hem via `PUT /api/route`, zie `HANDOVER.md`); de server controleert dan of de data aansluiten. De
volgorde in de lijst is de volgorde van de reis. Een stop heeft een unieke `id`; notities en de
dagplanning hangen aan die `id` en aan de datum, dus verander ze niet als er al iets bij staat.

## GitHub Pages

De oude versie op https://ven0x-s.github.io/NZ-roadtrip/ heeft geen server. Deze code werkt daar
alleen lezen, met de startversie uit `data/`.
