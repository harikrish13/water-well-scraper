# Source: <Agency — Dataset>

| | |
|---|---|
| **Adapter ID(s)** | `<st>-<agency>-<dataset>` |
| **States** | XX |
| **Data types** | wells / levels / quality |
| **Strategy** | api / download / html / browser — and why |
| **Status** | candidate / verified (date) / rejected (reason) |
| **Homepage** | URL |
| **Credentials** | none / `WS_...` (optional/required) and how to obtain |
| **Known test county** | Name (GEOID): expected ≥ N wells |

## What the source contains
A short description: coverage, update frequency, known gaps.

## Candidate endpoints (fill in during M0)
| Purpose | Method + URL | County parameter | Pagination | Notes |
|---|---|---|---|---|

## Verified endpoints
| Purpose | Method + URL | Verified on | Sample saved as |
|---|---|---|---|

## County mapping
How `CountyRef` maps to the source's county parameter (name casing, code table, spatial query).

## Field mapping
| Source field | Normalized field | Transform |
|---|---|---|

## Rate limits and etiquette
The documented limit, or the default. Bulk file size. Caching notes.

## Terms review
- Terms/disclaimer URL:
- Automated access addressed?:
- Required attribution:
- Reviewed by / date:

## Quirks and risks
Known data issues, sentinel values, CRS, site-change risk.

## Expectations (site-change detection)
`requiredRawFields`, `minRecordsForKnownCounty`.
