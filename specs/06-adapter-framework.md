# 06 — Source Adapter Framework

Every data source is a **SourceAdapter**. The core never contains source-specific logic. To add a source,
add one module under `src/adapters/<state>/`, one spec under `specs/sources/`, fixtures, and a registry entry.

## Contract

```ts
type DataType = 'wells' | 'levels' | 'quality';
type Strategy = 'api' | 'download' | 'html' | 'browser';   // in order of preference

interface CredentialRequirement {
  key: string;                 // e.g. "WS_CO_DWR_API_KEY"
  required: boolean;           // false = optional (e.g. raises rate limits)
  description: string;
  howToObtain: string;         // URL or instructions, shown by `creds list` and the UI
}

interface SourceAdapter {
  id: string;                  // "co-dwr-wellpermits"
  name: string;                // "Colorado DWR Well Permits"
  version: string;             // bump when the parsing/normalization changes; recorded in the summary
  homepage: string;
  specPath: string;            // "specs/sources/colorado.md"
  states: string[] | '*';      // ['CO'] or '*' for national
  dataTypes: DataType[];
  strategy: Strategy;
  hosts: string[];             // for rate-limit and robots preflight
  credentials: CredentialRequirement[];

  supports(county: CountyRef): boolean;               // default: state match
  healthCheck(ctx: AdapterContext): Promise<void>;    // cheap probe; throws on failure

  /** Stream raw records. Must honor ctx.signal and ctx.request.dataTypes / since / until / maxRecords. */
  fetch(ctx: AdapterContext, county: CountyRef): AsyncIterable<RawRecord>;

  /** Pure function: raw → zero or more normalized records. No I/O. */
  normalize(raw: RawRecord, ctx: NormalizeContext): NormalizedRecord[];
}

interface RawRecord {
  kind: DataType;              // which normalized type it will become
  sourceRecordId: string;
  payload: unknown;            // parsed JSON object, CSV row, or extracted HTML fields
  rawRef: string;              // pointer into the raw store
  sourceUrl?: string;
  retrievedAt: string;
}

type NormalizedRecord =
  | { type: 'well'; record: Well }
  | { type: 'level'; record: WaterLevel }
  | { type: 'quality'; record: WaterQualityResult };
```

### `AdapterContext`

| Member | Purpose |
|---|---|
| `request` | `{ dataTypes, since?, until?, maxRecords? }` |
| `http: HttpClient` | Rate-limited, retrying, caching fetch (below) |
| `browser(): Promise<BrowserSession>` | Lazily gets a Playwright context from the pool (below) |
| `arcgis: ArcGisClient` | Paginated ArcGIS REST `query` helper (below) |
| `raw: RawStore` | `saveJson(name, obj)`, `saveText`, `saveBinary`, `saveStream`; returns a `rawRef` |
| `creds: { get(key): string \| undefined }` | Returns only the keys this adapter declared |
| `log: Logger` | Child logger bound to `{runId, adapter}` |
| `phase(text)` | Describe the current step ("downloading the statewide archive…"); shown in the CLI log and the UI. Record counts are tracked by the RunManager. |
| `config` | `{ includePersonalNames }` |

Adapters must not contain county-specific values (names, codes, IDs). Health checks probe county-independent endpoints. Test counties live in `test/live/known-counties.json`.
| `signal: AbortSignal` | Cancellation |
| `tmpDir` | Scratch space inside the run folder, deleted on success |

Adapters MUST NOT import Playwright, `fetch`, or `fs` directly. They go through the context so that rate
limits, caching, logging, redaction, and tests apply uniformly. An ESLint `no-restricted-imports` rule enforces this.

## Acquisition methods: all of them

*Changed 2026-11-11 (professor feedback).* Previously this section said "choose the highest strategy that works". Now **every source is
attempted with every method it offers, and all methods run in the same scrape**:

| Method (`strategy`) | Meaning | Typical tooling |
|---|---|---|
| `api` | A documented REST / OGC / ArcGIS endpoint | `ctx.http`, `ctx.arcgis` |
| `download` | An official file: bulk zip/CSV, or a generated export (ArcGIS Hub CSV) | `ctx.http.download`, `hubExportCsv` |
| `html` | A web form or page fetched over HTTP, no browser | `ctx.http` + cookies / cheerio |
| `browser` | The agency's own web app driven in Chromium (forms, map viewers) | `ctx.browser()`, `openViewer` + `queryCountyInPage`, `captureJson` |

- One adapter = one source × one method (IDs like `tx-twdb-gwdb` (download), `tx-twdb-arcgis` (api), `tx-twdb-viewer` (browser)).
- A method a source does not offer is documented as **not available, with the reason** in the source spec and in
  [13](13-how-it-works.md) (e.g. CO bulk files: HTTP 403 to automated clients; NC: map images only, no data API).
- Duplicate records across methods are expected and linked, never dropped ([05](05-data-model.md#duplicates)).
- **ArcGIS viewer pattern** (TX, OK): open the agency viewer, record the map services the page loads, then query the matching layer
  *through the page* with the county's bounding box and keep points inside the county polygon. This is generic: no layer IDs or
  county lists in code beyond the service name to look for.
- **Browser pacing:** browser adapters call `ctx.http.throttle(url)` before each page action, so per-host rate limits and robots.txt
  crawl delays apply to them as well.

## HttpClient

- `get/post(url, opts) → Response`, plus helpers `json()`, `text()`, `stream()`, `download(url, destPath)`.
- **Rate limiting**: one `bottleneck` limiter per host. The settings come from config `rateLimits[host]`,
  else the adapter's `defaultRateLimit`, else the global default (1 req/s, 2 concurrent).
- **Retries**: up to 5 attempts on network errors, 408, 429, 500, 502, 503, 504. Exponential backoff
  (base 1 s, factor 2, max 60 s, full jitter). Honors `Retry-After`. A 4xx other than these is not retried.
- **Timeouts**: 120 s per request by default (adapters may raise it). Downloads have an idle timeout instead of a total timeout: 2 min by default, 10 min for WQP, which pauses for minutes while it queries.
- **Cookies**: an optional per-call `CookieJar`. Redirects are followed manually so cookies set on a 302 are kept (needed for session-based search forms such as KGS WIZARD).
- **Cache**: a disk cache in `cacheDir`, keyed by `sha256(method + url + body)`. TTL from config.
  It stores the body, status, headers, and the original fetch time. GET only, unless the adapter opts in for
  idempotent POST searches. `--no-cache` skips cache reads.
- **Headers**: sends the config `userAgent` (see [11](11-responsible-scraping.md)) and `Accept-Encoding: gzip, br`.
- **Logging**: `http.request` at debug level with method, **redacted URL**, status, ms, bytes, `cached`, and attempt.
- Every request and retry is counted per adapter for the summary.

## ArcGIS helper

Many state portals (OK, NC, and TX viewers) are ArcGIS-based. `ctx.arcgis.query(layerUrl, opts)`:
- Calls `<layerUrl>/query` with `where`, `outFields=*`, `outSR=4326`, `f=json` (or `geojson`), and optional
  `geometry` (the county envelope or polygon) + `spatialRel=esriSpatialRelIntersects`.
- Paginates with `resultOffset` / `resultRecordCount`, using the layer's `maxRecordCount` from layer metadata,
  until `exceededTransferLimit` is false.
- If pagination isn't supported, it falls back to `returnIdsOnly=true` and then batches of `objectIds`.
- Yields features one by one.

## BrowserPool (Playwright)

- One Chromium browser per process, launched lazily. Each adapter gets its own `BrowserContext` (isolated cookies).
- Defaults: headless (`--headed` overrides), viewport 1366×900, locale `en-US`, timezone `America/Chicago`
  (overridable per adapter), and the configured user agent.
- Resource blocking: abort `image`, `font`, and `media` requests by default (configurable per adapter, since some map apps need tiles).
- Helpers on `BrowserSession`:
  - `captureJson(page, urlMatcher, action) → Promise<any[]>`: registers a `page.on('response')` listener,
    runs the action (clicks, form fill), and collects the matching JSON bodies. Each body is saved to the raw store.
  - `waitForIdle(page, { quietMs = 1000 })`: waits until no matching requests have been in flight for `quietMs`.
  - `paginate(page, { next: Locator, until })`: clicks Next until it is disabled or `until()` returns true.
- Locators MUST use role/text/label selectors (`getByRole`, `getByLabel`) over CSS classes, because generated class names change between builds.
- **On failure**: the pool saves `traces/<adapter>.zip` (Playwright trace) and `screenshots/<adapter>-<n>.png` into the run folder.
- **Login flows**: adapters that log in set `handlesLogin: true`. For those adapters, tracing and
  screenshots are disabled during the login step, so typed secrets are not captured ([07](07-credentials.md)).
- **CAPTCHA / bot wall**: if the page shows a CAPTCHA or a known bot-challenge page, the adapter stops with
  `AdapterBlockedError` (status `blocked`). It does not try to get past it ([11](11-responsible-scraping.md)).

## robots.txt Crawl-delay

Preflight reads each adapter host's robots.txt. A `Crawl-delay` is applied to that host's limiter for **every** strategy
(e.g. ncwater.org asks for 10 s). Allow/Disallow rules gate `html` and `browser` adapters ([11](11-responsible-scraping.md)).

## Site-change detection

Scrapers break silently when sites change. Each adapter declares `expectations`:

```ts
expectations: {
  minRecordsForKnownCounty?: { geoid: string; wells: number };  // used by live smoke tests
  requiredRawFields: { wells: string[]; levels?: string[]; quality?: string[] };
}
```

If more than 20% of raw records lack a required field, or a fetch returns 0 records where the source's own
count said > 0, log `adapter.site_change_suspected` (warn). It is surfaced in the summary.

## Registry

`src/adapters/registry.ts` exports the array of adapters. `plan(countyRef, request)` filters by `supports()` and
`dataTypes`, then applies `--sources` filters. Registration is explicit (no file-system auto-discovery) so the
build output is predictable.

## Recon

`well-scraper recon --url <url>` ([02](02-cli.md#recon-developer-tool)) records network traffic while a developer
uses an SPA by hand. The workflow for a new browser-based source:

1. Run recon, and search for one county the way a user would.
2. Read `endpoints.md`. Find the request that returns the well list, and its pagination and county parameters.
3. Try calling it directly with `curl` or a short script. If it works without a browser session, implement it
   as `api`. If it needs cookies or tokens from page load, implement it as `browser` with `captureJson`, or open
   the page once to get the token and then use `http` with that token.
4. Save sanitized samples as test fixtures.
5. Document the findings in the source spec.

## Adding a new source: checklist

- [ ] Copy [sources/_template.md](sources/_template.md) and fill it in (endpoints, ToS notes, field mapping).
- [ ] Implement the adapter, and register it.
- [ ] Add fixtures and a contract test ([10](10-testing.md)).
- [ ] Add a live smoke test county with an expected minimum count.
- [ ] Document any credential keys in `.env.example`.
