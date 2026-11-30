# 00 — Overview

## Problem

Water well data in the US is spread across federal (USGS, EPA) and state agency portals. Each portal
has its own format, search model, and technology. Some have clean REST APIs. Some offer bulk downloads.
Some are map-based single-page apps (React/Angular/ArcGIS JS) whose data is only reachable through a
browser. Gathering everything for one county by hand takes hours.

## Goal

Given a **state** and a **county**, collect all publicly available well records for that county from
every supported source. Normalize them into one schema, save them as CSV + JSON, and produce a log and
a run report that say what was collected, from where, and what failed.

## Goals (v1)

1. `well-scraper scrape --state Texas --county Travis` produces a complete output folder with no manual steps.
2. Supports TX, CO, KS, OK, and NC with state-specific sources, and **any** US county via the USGS/WQP baseline.
3. Collects three data types: **wells** (location + construction), **water levels**, and **water quality**.
4. Handles SPA websites through Playwright, preferring their underlying JSON APIs over DOM scraping.
5. Finds credentials (API keys, logins) locally without the user typing them on each run.
6. Isolates failures: one broken source never loses the data from the other sources.
7. Writes a structured log and a human-readable run summary at the end of every run.
8. Lets developers add a new source by writing one adapter module and one source spec, with no core changes.

## Non-goals (v1)

- Downloading scanned documents or PDFs (driller logs, well reports). The data model leaves room for this later.
- Defeating CAPTCHAs, paywalls, or access controls. Only public data, or data the user is entitled to with their own credentials.
- Hosting as a multi-user internet service. The web UI binds to localhost only.
- Automatically merging duplicate wells across sources. v1 *flags* likely duplicates and does not merge them.
- Scheduling and recurring runs (can be done externally with Task Scheduler/cron through the CLI).

## Users

- **Primary:** one analyst on a Windows workstation who runs scrapes for specific counties and opens the CSVs in Excel/GIS.
- **Secondary:** a developer (human or AI agent) who adds or fixes source adapters.

## Success criteria

- For each v1 state, a run for a test county (see [12-roadmap.md](12-roadmap.md)) returns ≥ 1 well, and
  the well count is within 5% of the count shown on the source portal for the same county.
- Re-running the same county within the cache window makes no network requests to unchanged sources.
- A source outage produces run status `partial`, a clear error in the summary, and complete output from the other sources.

## Glossary

| Term | Meaning |
|---|---|
| **Adapter** | A module that knows how to fetch and normalize data from one source. |
| **Source** | One dataset at one agency, e.g. TWDB Groundwater Database. |
| **Run** | One execution for one state + county. It has a unique `runId` and its own output folder. |
| **FIPS / GEOID** | Census codes: 2-digit state, 3-digit county, 5-digit combined GEOID (e.g. `48453` = Travis County, TX). |
| **SPA** | Single-page application. The page loads data through XHR/fetch after the initial HTML. |
| **Recon** | A developer mode that records the network traffic of an SPA to find its hidden JSON API. |
| **WQP** | Water Quality Portal (USGS + EPA + states), a national water-quality data service. |
| **GWDB / SDR** | TWDB Groundwater Database / Submitted Driller's Reports (Texas). |
| **WWC5 / WIZARD** | KGS water well completion records / water level database (Kansas). |
| **DWR / CDSS** | Colorado Division of Water Resources / Colorado's Decision Support Systems. |
| **OWRB** | Oklahoma Water Resources Board. |
| **NC DWR** | North Carolina Division of Water Resources (NC DEQ). |
