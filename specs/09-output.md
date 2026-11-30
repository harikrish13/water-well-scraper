# 09 — Output

## Folder layout (grouped by day)

*Changed 2026-11-11 (professor feedback): records are grouped by the **day** they were collected, not by run date/time.*

```
<outputDir>/
└─ 2026-11-11/                         # local calendar day the data was collected
   └─ TX/
      └─ travis-48453/                 # <county slug>-<GEOID>
         ├─ wells.csv / wells.jsonl    # everything collected for this county today, all runs merged
         ├─ water_levels.csv / .jsonl
         ├─ water_quality.csv / .jsonl
         ├─ duplicates.csv             # well_uid_a, well_uid_b, basis, distance_m, methods
         ├─ day-summary.md / .json     # totals by source & method, the runs that contributed
         ├─ manifest.json              # day files: rows, bytes, sha256
         ├─ parts/<adapter>.<type>.jsonl   # per-source store the combined files are rebuilt from
         └─ runs/
            └─ 20261111T161450Z-tx-travis-a1b2/
               ├─ run-summary.md / .json
               ├─ run.log.jsonl
               ├─ rejected.jsonl
               ├─ manifest.json        # raw file counts/bytes
               ├─ traces/  screenshots/  (browser adapters, on failure or --trace)
               └─ raw/<adapter-id>/    # responses as published + request-index.jsonl
```

**Merging.** When a run finishes, each adapter's records are merged into `parts/<adapter>.<type>.jsonl`: a record with the same key
(`well_uid` for wells; `source` + `source_record_id` for levels and quality) replaces the earlier copy, and all other records are kept.
Then the day's combined files are rebuilt from every part and duplicate linking runs over the whole day. A lock file serializes merges,
so two runs for the same county on the same day are safe. Adapters must therefore emit **stable** `source_record_id`s (no row numbers
that change with filters).

- Statewide bulk archives (TWDB, KGS, Hub exports) are **not copied** into `raw/`: `request-index.jsonl` records the URL, the shared cache
  path and the fetch time, and `raw_ref` looks like `cache:<file>!<entry>#L<line>`.
- The `raw/` folders keep re-normalization possible without the network.

## Formats

### CSV
- RFC 4180, comma-delimited, `\r\n` line endings, UTF-8. A **BOM** is added when `csv.bom` is true (the default, so Excel on Windows shows accents correctly).
- Header row = schema field names in schema order ([05](05-data-model.md)).
- `null` → empty cell. Booleans → `true`/`false`. Arrays → `;`-joined. Objects (`alt_ids`) → compact JSON string.
- Numbers: plain decimal, no thousands separators, no scientific notation.
- Rows are written in the order they are produced. A final sort is **not** required (files can be large).

### JSON
- **JSON Lines** (`.jsonl`): one normalized record per line, with the same fields as the CSV but with native
  types (arrays/objects not flattened). JSONL is used instead of a single JSON array, so that counties with
  millions of quality rows stream without loading everything into memory. Any JSON tool can read it line by line.

### `manifest.json` (day folder)
```json
{
  "day": "2026-11-11",
  "schemaVersion": "1.0",
  "files": [{"path": "wells.csv", "rows": 5320, "bytes": 1882110, "sha256": "..."}],
  "raw": [{"adapter": "tx-twdb-gwdb", "files": 4, "bytes": 88211012}]
}
```

`schemaVersion` is bumped on any change to the normalized schema. Changes that add fields are minor bumps. Renames and removals are major bumps.

## Writing rules

- Writers stream to `*.partial` files and rename them on finalize. A crash leaves `.partial` files, which `--resume` cleans up.
- Empty data types still produce files with only a header row, so downstream tooling can rely on the files existing.
- File handles are closed and the sha256 is computed when the file is finalized (hashing streams as data is written).
- Disk space check: before fetching, warn if less than 2 GB is free on the output volume.

## Retention

No automatic deletion in v1. `well-scraper runs list` shows the size of each run. A `runs prune --keep N` command is a candidate for later.
