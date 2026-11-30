# 07 — Local Credentials

Some sources need or benefit from credentials: an API key that raises rate limits (USGS, Colorado DWR), or
in the future a login to a state portal. The tool **looks for them locally**, so the user never passes
secrets on the command line.

## Key naming

`WS_<SOURCE>_<FIELD>`, upper snake case. Examples:

| Key | Used by | Required? |
|---|---|---|
| `WS_USGS_API_KEY` | `us-usgs-waterdata` | Optional (higher rate limit) |
| `WS_CO_DWR_API_KEY` | `co-dwr-*` | Optional (higher daily request limit) |
| `WS_<ID>_USERNAME` / `WS_<ID>_PASSWORD` | Future login-based adapters | Per adapter |

Every key MUST be listed in `.env.example` with a comment that names the adapter and how to obtain the key.

## Resolution order

`CredentialResolver.get(key)` checks these in order and returns the first hit:

1. **Process environment**: `process.env[key]` (CI, or values exported in the shell).
2. **Project `.env`**: the `--env-file` path, or `./.env`. Parsed with `dotenv` **without** mutating `process.env`.
3. **User `.env`**: `%APPDATA%\water-well-scraper\.env` (Windows), or `~/.config/water-well-scraper/.env`.
4. **OS credential store**, through `@napi-rs/keyring`. Service: `water-well-scraper`. Account: the key name.
   - Windows: Credential Manager (Generic Credentials, target `water-well-scraper:<KEY>`, written by the library).
   - macOS: Keychain. Linux: Secret Service (libsecret). If the store is unavailable (e.g. headless Linux without D-Bus), log one warning and skip this step.
5. **Interactive prompt** (CLI only, TTY only, only for a `required` key): hidden input, followed by
   "Save to the OS credential store? (y/N)". Never in the web UI or with `--json`.

The resolver also returns the **origin** (`env | project-env | user-env | keyring | prompt`). The origin, never the value,
is shown in `creds list`, the UI, and the run summary.

Values are resolved once per run during preflight and cached in memory for that run only.

## Writing credentials

- `well-scraper creds set <KEY>` and `PUT /api/credentials/:key` write **only** to the OS credential store.
- The tool never writes `.env` files. Users edit those themselves.
- `creds delete` removes the key from the OS store only. If the key is still present in env/.env, print a note saying so.
- Unknown keys (not declared by any adapter) are rejected by `set`, which prevents typos.

## Missing credentials

- Optional key missing → log `credentials.optional_missing` (info) with `howToObtain`, and run the adapter without it.
- Required key missing → the adapter status is `skipped_missing_credentials`. The summary lists the key and how to get it.
  If every adapter is skipped this way, the run exits with code 4.
- Credential rejected by the source (401/403 on an authenticated call) → the adapter fails with
  `CredentialRejectedError`. The summary says "credential for KEY was rejected" (without the value).

## Redaction (MUST)

- Every secret value resolved during a run is registered with `redaction.ts`.
- The logger has a redaction hook that replaces any registered value appearing in a log message or
  serialized field with `***`. It also uses pino `redact` paths for `headers.authorization`, `headers["x-api-key"]`,
  `*.password`, `*.apiKey`, and `*.token`.
- URLs are logged through `redactUrl()`, which masks query params named `apikey|api_key|key|token|password|access_token`
  (case-insensitive) as well as any registered value.
- Raw store writes go through the same scrubber for text/JSON payloads. Saved request metadata never includes auth headers.
- Playwright traces and screenshots are disabled during login steps ([06](06-adapter-framework.md#browserpool-playwright)).
- Unit tests feed a known secret through every sink (console, file log, raw store, summary, SSE) and assert it never appears.

## Files and git hygiene

- `.gitignore` contains `.env`, `.env.*` (but not `.env.example`), `output/`, `cache/`, and `**/traces/`.
- `doctor` warns if `.env` exists inside a git repo and is not ignored.
