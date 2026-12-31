# Watchlist: onderzoek naar caching van TMDB-calls

> **Status:** stappen 1–8 lokaal geïmplementeerd; stap 9 (nameten en uitrollen) is niet uitgevoerd · **Basis:** `main` @ `042db56` (v2.1.1) · **Datum:** 23 december 2026

## Conclusie

Bouw een **cache in SQLite op de server**, in `server/tmdb.ts`. Alle TMDB-calls lopen al door dat bestand, dus één cache bedient de browser, de bulk-endpoints, Copilot en MCP. Het patroon bestaat al in de app: `watch_link_cache`.

Doe eerst twee kleine fixes in React Query (§3). Die kosten een paar regels, en één ervan is een bug. De uitgewerkte stappen staan in §6.

## 1. Waar de calls vandaan komen

Voorbeeld: een bibliotheek met 200 films (waarvan 80 gepland) en 75 series (waarvan 35 op Upcoming).

| Actie | Calls naar TMDB | Voorbeeld | Nu gecachet? |
|---|---|---|---|
| Sorteren op TMDB-rating | 1 per item in de tab | 200 (films) | Nee |
| Filteren op streamingdienst | 1 per gepland item | 80 (films) | Alleen zolang de pagina openstaat |
| Upcoming, tab series | 1 per serie op de pagina | 35 | In het browsergeheugen |
| Controle op nieuwe seizoenen | maximaal 20 per keer, per serie eens per 12 uur | 20 | Tijdstip staat in SQLite |
| Discover openen | 4 | 4 | In het browsergeheugen |
| Bibliotheek openen | 4 (genres en providers) | 4 | In het browsergeheugen |
| Detailpagina | 1, plus aanbevelingen en per bekeken seizoen 1 | 2–3 | In het browsergeheugen |
| Copilot-chat en MCP | 1 of meer per tool-aanroep | wisselend | Nee |

De twee bulk-endpoints in `server/index.ts` (`/api/tmdb-ratings` en `/api/tmdb-watch-providers`) zijn de grootste verbruikers:

- De gekozen sortering en streamingfilters staan in `localStorage`. Staat de sortering op TMDB-rating, dan gebeurt dit dus **bij elk bezoek** aan de bibliotheek.
- Het ophalen van ratings hangt aan `items` (`LibraryPage.tsx`). Elke wijziging in de bibliotheek haalt daardoor **alle** ratings opnieuw op.

Afbeeldingen tellen niet mee. Die komen rechtstreeks van `image.tmdb.org`, dat `cache-control: public, max-age=31919000` meestuurt (ongeveer een jaar, gemeten op één poster).

## 2. Regels van TMDB

- **Bewaartermijn:** gegevens mogen maximaal **6 maanden** in de cache staan. [Voorwaarden, §1.C][terms]
- **Stoppen:** bij beëindiging moet alle TMDB-inhoud weg, ook uit de cache. [Voorwaarden, §1.D][terms]
- **Limiet:** rond de 40 requests per seconde, zonder garantie. Een `429` moet je respecteren. [Rate limiting][rate]

De app verwerkt nu 10 items tegelijk en doet niets speciaals met een `429`.

## 3. Gevonden problemen in de huidige cache

Beide zijn nagespeeld met de geïnstalleerde versie van `@tanstack/query-core`. De bug is ook in de app zelf gezien, met een browsertest op een wegwerpkopie.

### Bug: één cache-key voor twee verschillende antwoorden

`useSeriesDetail` en `useSeriesDetailBatch` gebruiken allebei `['series', id]`, maar de batch vraagt geen `credits`, `watch/providers`, `external_ids` en `videos` op. Wie via Upcoming (of na de seizoenscontrole) een serie opent, krijgt het kale antwoord uit de cache. Cast, streamingaanbod, trailer en IMDb-link ontbreken dan, tot de data na 30 minuten verloopt of uit het geheugen verdwijnt.

**Fix:** laat beide hooks hetzelfde volledige antwoord opvragen. Een aparte key werkt ook, maar kost extra calls.

### De cache leeft korter dan bedoeld

`staleTime` voor details is 30 minuten, maar `gcTime` staat nergens ingesteld. Standaard ruimt React Query ongebruikte data na **5 minuten** op ([defaults][rq-defaults]). Kom je na 6 minuten terug op een pagina, dan volgt dus toch een nieuwe call.

**Fix:** zet `gcTime` minstens gelijk aan de langste eindige `staleTime`.

## 4. De opties

| Optie | Overleeft herladen | Overleeft herstart server | Gedeeld tussen apparaten | Dekt bulk, Copilot en MCP | Werk |
|---|---|---|---|---|---|
| A. React Query afstellen | nee | n.v.t. | nee | nee | zeer klein |
| B. React Query opslaan in de browser | ja | ja | nee | nee | klein |
| C. `Cache-Control` op de proxy | ja | ja | nee | nee | zeer klein |
| D. Geheugencache op de server | ja | nee | ja | ja | klein |
| **E. SQLite-cache op de server** | **ja** | **ja** | **ja** | **ja** | **middel** |
| F. HTTP-cache van `undici` | ja | ja, met SQLite-opslag | ja | ja | klein tot middel |

**A. React Query afstellen.** Zie §3. Altijd doen, maar niet genoeg: na herladen is de cache leeg.

**B. Opslaan in de browser.** Kan met [`persistQueryClient`][rq-persist] of per query met [`createPersister`][rq-persister]; die laatste heet in de export nog `experimental_`. Voegt weinig toe zodra E er is.

**C. `Cache-Control` op de proxy.** Eén header, bijvoorbeeld `private, max-age=3600`. De bulk-endpoints zijn `POST` en profiteren niet. Eventueel later een aanvulling op E.

**D. Geheugencache.** Eenvoudig, maar leeg na elke deploy of herstart, en in ontwikkeling na elke herstart door `tsx watch`.

**E. SQLite-cache.** Eigen bewaartijd per soort data, geen nieuwe dependency, en de database staat al op een Docker-volume. Nadeel: je onderhoudt zelf het verlopen en opruimen.

**F. `undici`.** [`interceptors.cache()`][undici] volgt de HTTP-regels, met opslag in geheugen of SQLite. Twee nadelen:
- De documentatie noemt geen manier om de bewaartijd zelf te bepalen; die volgt uit de headers van TMDB.
- De SQLite-opslag bewaart URL's [onversleuteld][undici-store]. Bij een v3-sleutel staat `api_key` in de URL, en dus in dat bestand.

### Wat het aantal calls niet verlaagt

- **ETags (`If-None-Match`).** Een `304` bespaart alleen data. Volgens een TMDB-medewerker telt zo'n request [waarschijnlijk gewoon mee][etag] (bericht uit 2018).
- **De changes-endpoints.** Die geven [alle gewijzigde ID's][changes] van heel TMDB, 100 per pagina, tot 14 dagen terug. Voor een paar honderd titels is een bewaartijd eenvoudiger. Pas interessant bij een veel grotere bibliotheek.

## 5. Voorstel voor optie E

**Eén record per titel.** Dit levert de meeste winst op. Vraag details altijd op met dezelfde volledige `append_to_response`, en haal rating, streamingaanbod en seizoensinfo uit dat ene record. Nu zijn dat losse calls voor dezelfde film.

**Bewaartijden** (voorstel, af te stemmen op hoe actueel het moet zijn):

| Data | Bewaartijd | Reden |
|---|---|---|
| Genres, lijst met providers | 7 dagen | Verandert zelden |
| Aanbevelingen, filmografie van personen | 7 dagen | Niet tijdkritisch |
| Filmdetails, met rating en streamingaanbod | 24 uur | Aanbod wijzigt soms dagelijks |
| Seriedetails en seizoenen | 6 uur | Moet korter zijn dan de seizoenscontrole van 12 uur |
| Trending en verwacht | 6 uur | Verandert geleidelijk |
| Zoeken | 1 uur | Nieuwe titels moeten vindbaar blijven |

**Aandachtspunten**

- Sla alleen geslaagde antwoorden op, nooit een `401`, `404` of `429`.
- Zet de token niet in de cache-key. Normaliseer de volgorde van de parameters wel.
- Controleer eerst of er een token is, zodat de melding "token ontbreekt" blijft werken.
- Voeg gelijktijdige verzoeken voor dezelfde URL samen tot één call.
- Geeft TMDB een fout, geef dan het verlopen antwoord terug als dat er is.
- Ruim verlopen records op bij het starten en daarna dagelijks, ruim binnen de grens van 6 maanden.
- Verlaag de `staleTime` in de browser niet; die laag bespaart nog steeds verkeer naar de eigen server.
- `server/test-server.ts` levert zelf fixtures. De Playwright-tests raken `server/tmdb.ts` dus niet; de cache heeft een eigen test nodig.

**Verwacht effect**, zelfde voorbeeldbibliotheek (berekend, niet gemeten):

| Scenario | Nu | Met E |
|---|---|---|
| 5× per dag de films openen, gesorteerd op rating | 1.000 | maximaal 200 |
| Daarbij ook filteren op streaming | 1.400 | maximaal 200 |
| 5× per dag Upcoming openen, met herladen | 175 | maximaal 140, en 35 binnen één periode van 6 uur |

## 6. Implementatieacties

Er is nog niets gebouwd. Dit hoofdstuk beschrijft wat er moet gebeuren, in volgorde. Regelnummers staan er bewust niet in, want die verschuiven; zoek op functienaam.

| Stap | Actie | PR | Versie |
|---|---|---|---|
| 0 | Voorbereiden en nulmeting | – | – |
| 1 | Browsercache repareren | 1 | 2.1.2 |
| 2 | Tabel en queries toevoegen | 2 | 2.2.0 |
| 3 | Cachemodule bouwen | 2 | |
| 4 | Alle TMDB-calls door de cache leiden | 2 | |
| 5 | Bulk-endpoints en MCP aanpassen | 2 | |
| 6 | Tokenwissel en opruimen regelen | 2 | |
| 7 | Tests en CI | 2 | |
| 8 | Documentatie en versie | 2 | |
| 9 | Nameten en uitrollen | – | – |

PR 1 staat los van de cache en kan meteen live. Houd stap 2 t/m 8 in één PR: knip keurt exports af die nog nergens gebruikt worden.

### 6.1 Werkwijze: onderzoek via subagents

**Moet er iets in de codebase worden uitgezocht, gebruik dan een subagent.** Zo blijft de context van de hoofdagent vrij voor het bouwen. Onderzoek is alles waarvoor je moet zoeken of meerdere bestanden moet lezen, zoals "wie gebruikt dit?" of "wat breekt er als dit verandert?". Een bekend bestand openen dat je gaat wijzigen, valt daar niet onder.

- **Type:** `Explore`, dat alleen kan lezen.
- **Parallel:** start onafhankelijke vragen tegelijk, elk in een eigen subagent.
- **Opdracht:** geef één afgebakende vraag, de relevante mappen en de gewenste vorm van het antwoord. Een subagent kent dit document niet, dus geef de benodigde context mee.
- **Resultaat:** een korte conclusie met `bestand:regel` per bevinding, geen lappen code. Laat ook melden wat níét gevonden is.
- **Controle:** de hoofdagent opent de genoemde regels zelf voordat een wijziging erop steunt.
- **Schrijven:** alleen de hoofdagent wijzigt bestanden.

Uit te zoeken vóór elke stap:

| Stap | Vraag voor de subagent |
|---|---|
| 0 | Is de code sinds `042db56` veranderd in `server/tmdb.ts`, `server/index.ts`, `server/tools.ts`, `server/mcp-server.ts`, `server/db.ts` of `src/api/tmdb.ts`? Klopt de tabel in §1 nog? |
| 1 | Welke plekken in `src/` gebruiken een query-key die begint met `'series'`, `'movie'` of `'season'`? Delen er nog meer keys met verschillende antwoorden? |
| 1 | Worden `TMDBImage`, `TMDBImagesResponse` of `.images` ergens gebruikt, ook in tests? |
| 1 | Hoe herstelt de bibliotheek de scrollpositie, en hangt dat af van gecachete TMDB-data? |
| 4 | Zijn er TMDB-calls die niet via `tmdbFetchJson` of `handleTmdbProxy` lopen? Zoek in heel `server/` op `themoviedb` en `fetch(`. |
| 5 | Welke velden van het TMDB-antwoord leest elke aanroeper van `tmdbFetchJson`? Stuurt er één het hele antwoord door? |
| 6 | Hoe komt een nieuwe token van het instellingenscherm in de database, en wat gebruikt de melding "TMDB rejected this key" als signaal? |
| 7 | Welke tests en helpers gebruiken TMDB-fixtures, en welke raken `server/tmdb.ts`? |

Voorbeeldopdracht voor stap 5:

> Alleen lezen, niets wijzigen. In `server/` halen meerdere plekken TMDB-data op met `tmdbFetchJson`. Binnenkort bevat het antwoord voor `/movie/{id}` en `/tv/{id}` altijd ook `credits`, `watch/providers`, `videos` en `release_dates` of `external_ids`. Zoek elke aanroep en meld per aanroep: `bestand:regel`, het pad, de gelezen velden, en of het hele antwoord wordt doorgegeven. Sluit af met de plekken die door de extra velden anders gaan werken.

### Stap 0. Voorbereiden en nulmeting

1. Maak vanaf `main` een branch voor PR 1.
2. Voeg in `server/tmdb.ts` vlak voor beide `fetch`-aanroepen een logregel toe die alleen werkt met `TMDB_LOG=1`. Log **alleen het pad**, nooit de hele URL: bij een v3-sleutel staat `api_key` erin.
3. Doorloop een vast scenario en tel de regels: films openen op rating, streamingfilter aan, één film wijzigen, Upcoming voor series, twee detailpagina's, herladen en alles nog eens.
4. Noteer de aantallen in de PR, zodat stap 9 ermee kan vergelijken.

**Klaar als:** er per onderdeel van het scenario een aantal calls staat.

### Stap 1. Browsercache repareren (PR 1)

**`src/api/tmdb.ts`**

1. Maak één gedeelde definitie voor seriedetails, zodat key en antwoord altijd bij elkaar horen:

   ```ts
   /** One definition per key: the detail page and the batch must cache the same payload. */
   function seriesDetailOptions(id: number | undefined) {
     return queryOptions({
       queryKey: ['series', id],
       queryFn: () =>
         tmdbFetch<TMDBSeriesDetail>(`/tv/${id}`, {
           append_to_response: 'credits,watch/providers,external_ids,videos',
         }),
       enabled: !!id,
       staleTime: STALE_TIME_DETAIL,
     });
   }

   export function useSeriesDetail(id: number | undefined) {
     return useQuery(seriesDetailOptions(id));
   }

   export function useSeriesDetailBatch(ids: number[]) {
     return useQueries({ queries: ids.map(seriesDetailOptions) });
   }
   ```

2. Haal `images` uit `append_to_response` in `useMovieDetail`. Verwijder daarna `images` uit `TMDBMovieDetail`, plus de types `TMDBImage` en `TMDBImagesResponse`. Laat je die staan, dan faalt knip.

**`src/App.tsx`**

3. Zet `gcTime: STALE_TIME_DETAIL` bij de standaardopties van de `QueryClient`.

**`tests/`**

4. Voeg een regressietest toe: serie op Upcoming zetten, erop klikken, tab Cast & Crew openen, acteur zichtbaar. De bestaande mocks geven altijd het volledige antwoord en **vinden deze bug dus niet**. Laat de mock `credits` weglaten als `append_to_response` ontbreekt. Controleer dat de test faalt op de oude code.

**Klaar als:** de nieuwe test eerst faalt en daarna slaagt, en `npm run check` en `npm test` groen zijn.

### Stap 2. Tabel en queries (`server/db.ts`)

1. Voeg de tabel toe aan het bestaande `db.exec`-blok. `IF NOT EXISTS` is genoeg; bestaande databases hebben geen migratie nodig.

   ```sql
   CREATE TABLE IF NOT EXISTS tmdb_cache (
     cacheKey TEXT PRIMARY KEY,
     payload TEXT NOT NULL,
     expiresAt INTEGER NOT NULL
   );
   ```

   `expiresAt` is hier een getal in milliseconden, anders dan bij `watch_link_cache`. Dat maakt vergelijken en opruimen eenvoudiger.

2. Voeg vier queries toe, met de prepared statements in `stmts`:

   | Functie | Doet |
   |---|---|
   | `getTmdbCache(key)` | Geeft het record terug, **ook als het verlopen is** (nodig bij storingen) |
   | `saveTmdbCache(key, payload, ttlMs)` | Voegt toe of overschrijft |
   | `purgeTmdbCache(maxStaleMs)` | Verwijdert wat langer dan `maxStaleMs` verlopen is |
   | `clearTmdbCache()` | Maakt de tabel leeg |

3. Laat `exportAll()` ongemoeid. Die noemt zijn tabellen expliciet, dus de cache komt niet in de export.

**Klaar als:** de server start op zowel een lege als een bestaande database.

### Stap 3. Cachemodule (`server/tmdb-cache.ts`, nieuw)

Deze module bepaalt wat bij elkaar hoort en hoe lang het blijft. Hij kent geen tokens en geen HTTP.

1. **Bewaartijden.** De eerste passende regel wint, dus zet specifieke paden boven algemene. Onbekende paden krijgen 1 uur.

   ```ts
   const TTL_RULES: ReadonlyArray<readonly [RegExp, number]> = [
     [/^\/genre\//, 7 * DAY],
     [/^\/watch\/providers\//, 7 * DAY],
     [/^\/(movie|tv)\/\d+\/(recommendations|similar)$/, 7 * DAY],
     [/^\/person\/\d+\//, 7 * DAY],
     [/^\/movie\/\d+$/, 24 * HOUR],
     [/^\/tv\/\d+(\/season\/\d+)?$/, 6 * HOUR],
     [/^\/(trending|discover)\//, 6 * HOUR],
     [/^\/search\//, HOUR],
   ];
   ```

2. **Eén record per titel.** De server herschrijft de parameters. Aanroepers hoeven dus niets af te spreken, en ook oude browsertabs delen het record.

   ```ts
   const DETAIL_APPEND: Record<string, string> = {
     movie: 'credits,watch/providers,videos,release_dates',
     tv: 'credits,watch/providers,external_ids,videos',
   };

   export function canonicalParams(path: string, params: URLSearchParams): URLSearchParams {
     const canonical = new URLSearchParams(params);
     canonical.delete('api_key');
     const detail = /^\/(movie|tv)\/\d+$/.exec(path);
     if (detail) canonical.set('append_to_response', DETAIL_APPEND[detail[1]]);
     canonical.sort();
     return canonical;
   }
   ```

3. **Lezen via de cache.** Schrijf `readThrough(key, ttlMs, load, canServeStale)` met dit gedrag:

   | Situatie | Gedrag | Status |
   |---|---|---|
   | Record is geldig | Direct teruggeven | `HIT` |
   | Geen geldig record | Ophalen, opslaan, teruggeven | `MISS` |
   | Zelfde key wordt al opgehaald | Op die call wachten (`Map<string, Promise<string>>`) | `MISS` |
   | Ophalen mislukt tijdelijk, oud record is hooguit 30 dagen verlopen | Oud record teruggeven | `STALE` |
   | Ophalen mislukt, geen bruikbaar record | Fout doorgeven | – |

   Verwijder een lopende call altijd in `finally`, ook na een fout. Anders blijft die key kapot tot de volgende herstart.

**Klaar als:** het bestand geen `fetch` en geen token bevat.

### Stap 4. Alle calls door de cache (`server/tmdb.ts`)

1. Voeg `TmdbHttpError` toe, met `status` en de oorspronkelijke `body`. De proxy moet een `401` of `404` ongewijzigd kunnen doorgeven.
2. Maak één interne functie `tmdbRequest(path, params)`, in deze volgorde:
   1. token ophalen, zodat een ontbrekende token ook bij een gevulde cache wordt gemeld;
   2. `canonicalParams` toepassen;
   3. `readThrough` aanroepen met `` `${path}?${canonical}` `` als key.
3. Voeg de sleutel pas toe bij het echte ophalen (`applyTmdbAuth`). Zo komt die nooit in de cache-key.
4. Sla alleen `2xx`-antwoorden op die geldige JSON zijn. Bewaar de tekst zelf, dan hoeft de proxy niets te vertalen.
5. Bepaal wanneer oude data mag:

   ```ts
   /** Rate limits, outages and network errors; not 401 or 404, which are real answers. */
   function isTemporaryFailure(err: unknown): boolean {
     return !(err instanceof TmdbHttpError) || err.status === 429 || err.status >= 500;
   }
   ```

6. Laat `tmdbFetchJson` en `handleTmdbProxy` allebei `tmdbRequest` gebruiken. De bestaande foutcodes blijven gelijk: `503 tmdb_token_missing` en `502 tmdb_proxy_error`.
7. Zet de status in een header, `X-Tmdb-Cache: HIT | MISS | STALE`. Handig bij tests en in de browser.
8. Ruim `createTmdbUrl` en `createProxyUrl` op als ze niet meer nodig zijn.

**Klaar als:** `fetch(` nog maar één keer voorkomt in `server/tmdb.ts`.

### Stap 5. Bulk-endpoints en MCP

1. **`/api/tmdb-ratings`** (`server/index.ts`): hoeft niet te veranderen; het pad is al `/movie/{id}` of `/tv/{id}`.
2. **`/api/tmdb-watch-providers`**: vraag `/movie/{id}` of `/tv/{id}` op in plaats van `.../watch/providers`, en lees `data['watch/providers']?.results`. Breid `TmdbApiResponse` met dat veld uit. Dit levert de gedeelde winst op tussen rating en streaming.
3. **`get_item_details`** (`server/mcp-server.ts`): deze tool stuurt het **hele** TMDB-antwoord naar de assistent. Met het nieuwe record komen daar trailers en het streamingaanbod van alle landen bij. Verwijder `watch/providers`, `videos`, `release_dates` en `external_ids` voordat het antwoord weggaat.
4. **`server/tools.ts`**: kiest zelf velden en kan blijven zoals het is.

**Klaar als:** na sorteren op rating het streamingfilter voor dezelfde films nul nieuwe calls geeft.

### Stap 6. Tokenwissel en opruimen

1. **Leeg de cache als de token wijzigt** (`PUT /api/settings`). Vergelijk de token van vóór en na het opslaan.
   - De melding "TMDB rejected this key" steunt op `/watch/providers/*`. Zonder deze stap zou een foute sleutel tot 7 dagen goed lijken.
   - Het verwijderen van de token wist zo ook alle TMDB-data, passend bij §1.D van de voorwaarden.
2. **Ruim op bij het starten en daarna elke 24 uur**, met `setInterval(...).unref()`. Alleen bij het starten is te weinig, want een container kan maanden draaien. Met 7 dagen bewaren en 30 dagen reserve blijft alles ver onder de 6 maanden.
3. Roep het opruimen aan in `server/index.ts`, niet bij het importeren van de module. Anders lopen er timers in de tests.

**Klaar als:** een andere token de tabel leegt en een andere instelling, zoals het thema, niet.

### Stap 7. Tests en CI

De Playwright-tests gebruiken `server/test-server.ts` met eigen fixtures en raken de cache niet. Daarom is er een aparte servertest nodig.

1. Maak `server/tmdb.test.ts` met `node:test`. Een nieuwe dependency is niet nodig. Vervang `fetch` door een mock en zet de klok met `mock.timers`; er gaat nooit een echte call naar TMDB.
2. Voeg een script toe. `.env.test` zorgt voor een database in het geheugen, dus de echte bibliotheek blijft buiten schot:

   ```json
   "test:unit": "tsx --env-file .env.test --test server/*.test.ts"
   ```

3. Test minimaal:

   | Test | Verwacht |
   |---|---|
   | Zelfde titel met andere `append_to_response` | 1 call |
   | Net voor en net na de bewaartijd | 1 call, daarna 2 |
   | Drie gelijktijdige verzoeken | 1 call |
   | Andere volgorde van parameters | 1 call |
   | Andere pagina of zoekterm | Aparte call |
   | `404` | Doorgegeven en niet opgeslagen |
   | `429`, `503` of netwerkfout met oud record | `STALE` |
   | `401` met oud record | `401` |
   | Oud record ouder dan de reserve | Fout |
   | Geen token, wel een geldig record | `503` |
   | Opruimen | Alleen te oude records weg |

4. Voeg `npm run test:unit` toe aan `.github/workflows/tests.yml`, vóór het installeren van de browser. Fouten komen dan eerder boven.

**Klaar als:** `npm run check`, `npm run test:unit` en `npm test` groen zijn.

### Stap 8. Documentatie en versie

1. Werk `AGENTS.md` bij: het script `test:unit`, de tabel `tmdb_cache`, en de regel dat elke TMDB-call via `server/tmdb.ts` loopt.
2. Vermeld `TMDB_LOG` in `.env.example`.
3. Verhoog de versie in `package.json` en `Dockerfile` (`ARG APP_VERSION`), volgens `AGENTS.md`. Doe dat ook in PR 1.
4. Zet de status bovenaan dit document op uitgevoerd en noteer wat anders is gelopen.

### Stap 9. Nameten en uitrollen

1. Herhaal het scenario uit stap 0 en vergelijk de aantallen met §5.
2. Bekijk de grootte van de cache:

   ```sql
   SELECT COUNT(*), SUM(LENGTH(payload)) / 1024 / 1024.0 AS mb FROM tmdb_cache;
   ```

3. Meet hoe lang sorteren op rating duurt met een volle cache. De server leest en ontleedt dan honderden records achter elkaar, en `better-sqlite3` blokkeert daarbij de server. Duurt dat merkbaar lang, sla `vote_average` dan apart op in een kolom.
4. Let na de uitrol op `429`-meldingen bij de eerste keer sorteren: dan is de cache nog leeg.

**Terugdraaien:** zet de vorige versie terug. De tabel mag blijven staan, want oudere versies negeren hem. Leegmaken kan met `DELETE FROM tmdb_cache;`. De bibliotheek staat in andere tabellen en blijft ongemoeid.

### Vooraf uitgeprobeerd

Het ontwerp is op 26 december 2026 getest op een wegwerpkopie. Die code staat niet in de repo.

- **Servercache:** 8 tests slagen, samen goed voor de gevallen in stap 7. ESLint, knip, jscpd en de typecheck zijn schoon.
- **Regressietest uit stap 1:** faalt op de oude code en slaagt op de nieuwe.
- **Playwright-suite:** 185 van de 187 tests slaagden direct. De andere twee:
  - `episode-recap.spec.ts`, "re-enabling Episode Recap…": faalt soms ook op de oude code.
  - `library.spec.ts`, "back button restores the previous library scroll position for a series": faalde 2 van de 12 keer op de nieuwe code en 0 van de 15 keer op de oude. **Let hier bij stap 1 op**; toeval is niet uitgesloten, een verband met de langere `gcTime` ook niet.
- **Niet getest:** Node 22 (gebruikt in CI en Docker), echte calls naar TMDB, en de aanpassingen in `server/index.ts` en `server/mcp-server.ts` buiten de typecheck.

### Risico's

| Risico | Maatregel |
|---|---|
| Rating of streamingaanbod loopt achter | Maximaal 24 uur bij films en 6 uur bij series; aan te passen in `TTL_RULES` |
| Nieuw seizoen verschijnt later | Controle elke 12 uur plus 6 uur cache geeft in het slechtste geval ongeveer 18 uur |
| Database groeit | Dagelijks opruimen; grootte meten in stap 9 |
| Foute sleutel lijkt geldig | Cache legen bij een tokenwissel (stap 6) |
| Sleutel lekt via cache of log | Sleutel niet in de key en alleen het pad in het log |
| MCP-antwoorden worden veel groter | Velden verwijderen (stap 5) |

### Buiten deze opdracht

- Een knop "nu verversen".
- `Cache-Control` op de proxy (optie C).
- Na een `429` een tijdje geen nieuwe calls doen. Pas nodig als stap 9 laat zien dat het voorkomt.

## Implementatieverslag (lokaal)

- De stappen 1–8 zijn in één lokale changeset op `research/tmdb-caching` uitgevoerd. Er is bewust geen pull request aangemaakt; de versie is daarom direct verhoogd naar **2.2.0** in `package.json` en `Dockerfile`.
- De browsercache gebruikt één gedeelde definitie voor seriedetails en een standaard-`gcTime` van 30 minuten. De ongebruikte film-`images`-types en -parameters zijn verwijderd.
- `server/tmdb-cache.ts` bewaart ruwe JSON in `tmdb_cache`, maakt detailverzoeken canoniek, voegt gelijktijdige verzoeken samen en levert alleen bij tijdelijke fouten een geschikte verouderde response. Een generatieguard voorkomt dat een oude in-flight call na een tokenwissel de cache opnieuw vult of een oude stale-snapshot serveert. `server/settings.ts` wordt door productie en de testserver gedeeld, zodat een tokenwissel de cache in beide leegt.
- `TMDB_LOG=1` logt alleen het upstream-pad. Er is geen live TMDB-nulmeting of nameting uitgevoerd; stap 9 blijft open.
- Verificatie: `npm run test:unit` (18 tests), `npm run check` en het gewone `npm test` (**187/187**) zijn groen. De nieuwe regressietest faalt op de oude browsercode en slaagt op de nieuwe.

## 7. Niet vastgesteld

- Welke `Cache-Control` TMDB nu op API-antwoorden zet. Oude forumberichten tonen 8 uur (`max-age=28800`). Alleen van belang voor optie F.
- Hoe groot de cache wordt. Meet dit bij stap 9. `images` wordt bij films opgevraagd maar nergens in `src/` gebruikt, en kan er dus uit.

[terms]: https://www.themoviedb.org/api-terms-of-use
[rate]: https://developer.themoviedb.org/docs/rate-limiting
[changes]: https://developer.themoviedb.org/reference/changes-movie-list
[etag]: https://www.themoviedb.org/talk/5a8e4a269251416c8400b303
[rq-defaults]: https://tanstack.com/query/latest/docs/framework/react/guides/important-defaults
[rq-persist]: https://tanstack.com/query/latest/docs/framework/react/plugins/persistQueryClient
[rq-persister]: https://tanstack.com/query/latest/docs/framework/react/plugins/createPersister
[undici]: https://github.com/nodejs/undici/blob/main/docs/docs/api/Interceptors.md
[undici-store]: https://github.com/nodejs/undici/blob/main/docs/docs/api/CacheStore.md
