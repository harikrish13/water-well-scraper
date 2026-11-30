# 02 — CLI

Binary name: `well-scraper` (via `package.json` `bin`). During development: `npm run cli -- <args>`.

## Global flags

| Flag | Default | Meaning |
|---|---|---|
| `--config <path>` | — | Extra config file (merged last, before flags) |
| `--env-file <path>` | `./.env` | Alternate `.env` file |
| `--log-level <lvl>` | `info` | Console log level (`trace`…`fatal`). The file log always records at `debug`. |
| `--no-color` | — | Plain console output |
| `--json` | — | Machine output: print the final result as JSON to stdout and send logs to stderr |

## Commands

### `scrape`

```
well-scraper scrape --state <name|abbr|fips> --county <name|fips> [options]
```

| Option | Default | Meaning |
|---|---|---|
| `--state` | (prompt) | `Texas`, `TX`, or `48` |
| `--county` | (prompt) | `Travis`, `Travis County`, or `453`. Repeatable. Each county becomes its own run, executed one after another. |
| `--data <list>` | `wells,levels,quality` | Data types to collect |
| `--sources <list>` | all applicable | Adapter IDs to include. A `-` prefix excludes one, e.g. `--sources -us-wqp`. |
| `--since <date>` | — | Only collect levels/quality measured on or after this ISO date |
| `--until <date>` | — | Only collect levels/quality measured on or before this ISO date |
| `--out <dir>` | config `outputDir` | Output root |
| `--max-records <n>` | — | Per-adapter cap (for testing) |
| `--no-cache` | — | Bypass the HTTP cache for reads (responses are still written to it) |
| `--headed` | — | Show the browser window for Playwright adapters |
| `--trace` | off | Save a Playwright trace for every browser adapter. Traces are always saved on failure. |
| `--resume <runId>` | — | Resume an interrupted run ([01](01-architecture.md#resume)) |
| `--dry-run` | — | Resolve, plan, and preflight only. Prints which adapters would run and their credential status. |

If `--state` or `--county` is missing and stdin is a TTY, prompt for them (a state list, then county
autocomplete). If they are missing and stdin is not a TTY, exit with code 3.

Console output during a run: log lines for each phase and a progress line per adapter every 5 s, e.g.
`[tx-twdb-gwdb] progress: wells 1,204  levels 8,930  quality 0`. (A redrawn status line was dropped because it
interleaves badly with log output in Windows terminals.) When the run finishes, print the summary table and the output folder path.

### `counties`

```
well-scraper counties --state TX [--search trav]
```
Lists counties with their FIPS codes. Useful for checking spelling.

### `sources`

```
well-scraper sources list [--state TX] [--data levels]
well-scraper sources info <adapterId>
```
`list` prints each adapter's ID, states, data types, strategy (api/download/browser/html), credential
keys, and whether those keys are configured. `info` also prints the source spec path and the homepage URL.

### `creds`

```
well-scraper creds list                 # each known key: configured? where (env/.env/user .env/keyring)?
well-scraper creds set <KEY>            # hidden prompt for the value → stored in the OS credential store
well-scraper creds delete <KEY>         # removes it from the OS credential store
well-scraper creds test [<adapterId>]   # runs the adapter's credential check (e.g. a login probe)
```
Secret values are **never** printed. There is no `creds get`. See [07](07-credentials.md).

### `runs`

```
well-scraper runs list [--state TX] [--county Travis] [--limit 20]
well-scraper runs show <runId>          # prints run-summary.md
well-scraper runs open <runId>          # opens the run folder in the OS file explorer
```
Runs are discovered by scanning `outputDir` for `run-summary.json` files.

### `ui`

```
well-scraper ui [--port 4300] [--no-open]
```
Starts the local web server ([03](03-web-ui.md)) and opens the default browser unless `--no-open` is given.

### `recon` (developer tool)

```
well-scraper recon --url <url> [--out ./recon/<name>] [--filter json|all]
```
Opens a **headed** Chromium window at the URL. You use the site by hand (pick a county, run a search).
Recon records every XHR/fetch request and response. Closing the window writes:
- `network.har`: the full HAR
- `endpoints.md`: unique endpoints grouped by host and path, with method, query parameters seen,
  response content type, the top-level JSON keys or array length, and one sample response (truncated).

This is how a developer finds the JSON API behind an SPA before writing an adapter ([06](06-adapter-framework.md#recon)).

### `doctor`

Checks the environment and prints pass/warn/fail for each item:
- Node version ≥ 24
- Playwright Chromium installed
- Config valid, `contactEmail` set
- Output and cache dirs writable
- The OS credential store is reachable
- For each adapter: credential status, plus a `healthCheck()` reachability probe (skip with `--offline`)

## Exit codes

| Code | Meaning |
|---|---|
| 0 | `success` |
| 1 | `partial` (some adapters failed or were skipped) |
| 2 | `failed` |
| 3 | Invalid input (unknown/ambiguous state or county, bad flag) |
| 4 | A required credential is missing for **every** adapter in the plan |
| 130 | Cancelled (SIGINT) |

When several counties are given, the exit code is the worst status across all their runs.

## Examples

```bash
well-scraper scrape --state Texas --county Travis
well-scraper scrape --state CO --county "El Paso" --data wells,levels --since 2010-01-01
well-scraper scrape --state KS --county Finney --county Haskell --sources -us-wqp
well-scraper scrape --state NC --county Wake --dry-run
well-scraper scrape --state OK --county Texas      # Texas County, Oklahoma — state is the disambiguator
```
