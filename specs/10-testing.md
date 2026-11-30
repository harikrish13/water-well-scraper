# 10 — Testing

Runner: `vitest`. Scripts:

| Script | Runs | Network |
|---|---|---|
| `npm test` | unit + integration + e2e | **None** (any outbound network fails the test) |
| `npm run test:live` | live smoke tests | Real sources, opt-in, `LIVE=1` |
| `npm run lint` / `typecheck` | ESLint + `tsc --noEmit` | — |

## Unit tests (`test/unit`)

- **Geography**: every case in the [04](04-geography.md#acceptance-criteria) acceptance list; full coverage of
  `counties.json` (each GEOID resolves to itself).
- **Normalization helpers**: unit conversion, CRS conversion (with known control points), date precision parsing,
  sentinel → null.
- **Credentials**: resolution order with every combination of sources (with a mocked keyring); `set` rejects unknown keys.
- **Redaction**: a known secret pushed through the console log, file log, raw store, summary, and SSE never appears in any of them.
- **HttpClient**: retry/backoff (fake timers), `Retry-After`, the cache hit/miss/TTL, and per-host rate limiting.
- **ArcGIS helper**: pagination with `exceededTransferLimit`, and the objectIds fallback.
- **Dedupe**: ID links, spatial links at 29 m vs 31 m, the depth tolerance, and the grid index.
- **Report**: summary JSON → markdown snapshot test.

## Adapter contract tests (`test/integration/adapters`)

For each adapter, with recorded fixtures in `test/fixtures/<adapter-id>/`:

- HTTP fixtures are served through an `undici` `MockAgent`. Browser adapters use Playwright `routeFromHAR`
  with a HAR captured by `recon` (sanitized).
- Assertions:
  1. `fetch()` yields the expected number of raw records for the fixture county.
  2. Every raw record normalizes to valid schema records (zero rejections, unless the fixture includes deliberately bad rows).
  3. Golden-file check: the normalized output for the fixture equals `expected/*.jsonl` (update with `-u`).
  4. It honors `maxRecords`, `since`/`until`, and `signal` (abort mid-fetch → stops within 2 s).
- Fixtures are small (≤ 200 records). They are sanitized so they contain no personal names, plus a `README` with the capture date and the original URL.

## Integration (`test/integration/run-manager`)

Uses fake adapters (success, throws midway, slow, missing credential, blocked) to check:
- run status calculation (success/partial/failed/cancelled)
- records from the failed adapter are kept
- resume skips succeeded adapters and passes the checkpoint
- output files, manifest, and summary are consistent (row counts match)

## E2E (`test/e2e`)

- CLI: spawn `well-scraper scrape` against fixture-backed adapters (injected by env `WS_TEST_FIXTURES=1`), then assert exit codes and the output tree.
- Web UI: Playwright test starts `ui --no-open`, starts a run through the form, sees SSE progress, downloads `wells.csv`, and is rejected without the token.

## Live smoke tests (`test/live`)

One per adapter, using the "known county" from its source spec with `--max-records 50` (plus one full count
check where it is cheap). Each test asserts ≥ the expected minimum and checks that the required raw fields are present. Run them:
- before each release
- manually when a site-change warning appears
- optionally on a weekly schedule (outside v1 scope)

Live tests MUST obey the same rate limits and identify with the same User-Agent.

## Coverage

≥ 85% lines for `src/core` and `src/model`. Adapters are measured by their contract tests rather than by a coverage percentage.
