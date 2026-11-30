# 11 — Responsible Scraping

The tool collects **public** data from government agencies. These rules keep it a good citizen and keep
sources from blocking it. They are requirements, not suggestions.

## Prefer the least load

1. Use an official API or bulk download when one exists ([06](06-adapter-framework.md#strategy-guidance)).
2. Cache responses (24 h default). Share statewide downloads across county runs.
3. Request only the requested data types and date range.
4. Block images, fonts, and media in browser sessions.

## Rate limits

- Default: **1 request/second, 2 concurrent per host**. A robots.txt `Crawl-delay` always wins if it is slower. An adapter may raise this only if its source spec
  cites a documented limit that allows it.
- Honor `Retry-After` and back off on 429/503 ([06](06-adapter-framework.md#httpclient)).
- After 3 consecutive 429s, an adapter halves its rate for the rest of the run, and logs this.

## Identification

- User-Agent: `water-well-scraper/<version>` followed by a contact in parentheses. The contact comes from
  config `contactEmail`, which the user sets on purpose. The tool MUST NOT fill it in from any other source
  (such as the user's account or git config). If it's empty, the UA is just `water-well-scraper/<version>`,
  and `doctor` suggests setting one.
- Browser sessions use the standard Chromium UA, with `water-well-scraper/<version>` appended.
- No UA rotation, IP rotation, or fingerprint spoofing.

## robots.txt and terms of use

- Preflight fetches `robots.txt` for each host (cached for 24 h). For `html` and `browser` strategies, a path
  disallowed for `*` or for our UA makes the adapter stop with status `skipped_robots`. A documented API (`api`
  strategy) follows its API terms instead, which the source spec records.
- Each source spec has a **Terms review** section: the URL of the terms/disclaimer, whether automated access is
  addressed, required attribution, and the review date. An adapter MUST NOT be enabled by default until this section is filled in.
- Attribution strings required by sources are collected into `run-summary.md` under "Data sources & attribution".

## Access controls

- No CAPTCHA solving, no CAPTCHA-solving services, and no "stealth" plugins. On a CAPTCHA or bot challenge → status `blocked`, and the run continues with the other sources.
- No getting around logins, paywalls, or IP blocks. Credentials are used only where the user holds a legitimate account for that portal.

## Personal data

Well records often contain **private owners' names and addresses**. Even though they are public records:

- `includePersonalNames` defaults to **false**. When it is false, normalized `owner_name` is null, and owner
  name and owner address fields are left out of the **normalized** output.
- Raw files keep the source data as published (needed for re-normalization). The summary states this, and
  `raw/` should be treated as sensitive.
- Driller company names and license numbers are business licensing data, and are kept.
- Owner street addresses are never part of the normalized schema in v1.
