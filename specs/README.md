# Water Well Scraper — Specification Set

These specs guide the implementation of a Node.js tool that collects **public water well data** for a
given **US state + county**. You run it from a CLI or a local web UI. Each run writes normalized CSV/JSON
output plus a log and a run report.

> Status: **v1 implemented** — 2026-11-04. Source endpoints in `sources/` were verified against the live sites on that date
> (Oklahoma's query service was down; see its spec). Where the build deviates from the original plan, the spec says so.

## Decisions (from the planning Q&A)

| Topic | Decision |
|---|---|
| Runtime | Node.js ≥ 22 (22 LTS is what the target machine has), TypeScript (ESM) |
| Browser automation | **Playwright** (Chromium). Selenium was rejected: Playwright has native network interception (needed to capture JSON behind SPAs), auto-waiting, tracing, and a single `npm` install. |
| Interface | CLI **and** a local web UI (localhost only, plain HTML/JS, no build step) |
| v1 states | Texas, Colorado, Kansas, Oklahoma, North Carolina |
| National baseline | USGS Water Data APIs + Water Quality Portal (works for any US county) |
| Data types | Well location & construction, water levels, water quality |
| Out of scope (v1) | Document/PDF downloads (driller logs, scanned reports) |
| Output | Per-run folder with CSV + JSON Lines, raw responses, a manifest |
| Credentials | Environment / `.env` first, then the OS credential store (Windows Credential Manager, macOS Keychain, libsecret) |
| Logging | Structured JSONL log for each run, plus `run-summary.md` / `run-summary.json` at the end |
| Acquisition methods *(2026-11-11 feedback)* | Every source is attempted with **every method it offers**: public API, file download, and browser navigation all run. Each record carries `acquisition_method`; duplicates are linked for cleaning later ([06](06-adapter-framework.md#acquisition-methods-all-of-them)). |
| County-agnostic *(2026-11-11 feedback)* | No county data in source code; only the Census state/county list is built in. Everything else is resolved at run time ([13](13-how-it-works.md#3-what-is-hardcoded-and-what-is-not)). |
| Grouped by day *(2026-11-11 feedback)* | `output/<YYYY-MM-DD>/<ST>/<county>/` holds one merged dataset per county per day; each run's log/report lives under `runs/` ([09](09-output.md)). |
| Data API *(2026-11-11 feedback)* | Stored data can be queried over HTTP from the local server (`/api/data/...`, [03](03-web-ui.md#data-api)). |

## Reading order

| # | File | What it covers |
|---|---|---|
| 00 | [00-overview.md](00-overview.md) | Goals, non-goals, glossary |
| 01 | [01-architecture.md](01-architecture.md) | Components, tech stack, repo layout, run lifecycle |
| 02 | [02-cli.md](02-cli.md) | Commands, flags, exit codes |
| 03 | [03-web-ui.md](03-web-ui.md) | Local web UI, HTTP API, live progress |
| 04 | [04-geography.md](04-geography.md) | State/county input → FIPS + geometry |
| 05 | [05-data-model.md](05-data-model.md) | Normalized record schemas, units, validation, duplicates |
| 06 | [06-adapter-framework.md](06-adapter-framework.md) | Source adapter contract, HTTP/browser strategies, retries, recon tool |
| 07 | [07-credentials.md](07-credentials.md) | Local credential lookup, storage, redaction |
| 08 | [08-logging-and-run-report.md](08-logging-and-run-report.md) | Log events, the run summary |
| 09 | [09-output.md](09-output.md) | Output folder layout, file formats, manifest |
| 10 | [10-testing.md](10-testing.md) | Test strategy, fixtures, live smoke tests |
| 11 | [11-responsible-scraping.md](11-responsible-scraping.md) | Rate limits, robots/ToS, CAPTCHA policy, personal data |
| 12 | [12-roadmap.md](12-roadmap.md) | Milestones and acceptance criteria |
| 13 | [13-how-it-works.md](13-how-it-works.md) | **How the app acquires data**: run steps, and every source × method step by step |
| — | [sources/](sources/) | One spec per data source (USGS, TX, CO, KS, OK, NC) + template |

## Conventions used in these specs

- **MUST / SHOULD / MAY** follow RFC 2119 meaning.
- `WS_*` names are environment-variable/credential keys.
- Adapter IDs are kebab-case: `<state|us>-<agency>-<dataset>`, e.g. `tx-twdb-gwdb`.
- "Run" = one execution for one state + one county.
