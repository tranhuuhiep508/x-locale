# x-locale

Self-hosted translation management with multi-project dashboard, modules/tags,
activity log, AI auto-translate, Excel round-trip, and CLI sync.

## Prerequisites

- [uv](https://astral.sh/uv/), Python 3.14+, and Node.js 22.6+
- Postgres 16. Local dev starts it with Docker Compose. A native server is documented below.

## Quick start

```bash
cp .env.example .env
docker compose up -d postgres
```

`docker compose up -d postgres` creates `xlocale` and, on a new volume, `xlocale_test`. The database uses the image's default collation. The app does not need a C database: a migration pins the identifier columns to C (see [Database collation](#database-collation)).

The commands below are the setup. `scripts/dev.sh` is only a local shortcut and does not read `.env` as a shell script. `.env.example` keeps `AUTH_DEV_BYPASS=false`. For local dev with no OIDC, set `AUTH_DEV_BYPASS=true` in your `.env`. `seed-demo` runs when the bypass is off. It refuses when OIDC is configured or `ENV=production` unless `--allow-production` is passed. `--force` only deletes and recreates Demo App.

**Terminal 1 — backend:**

```bash
cd backend
uv sync --all-extras
uv run python -m app.cli migrate
uv run python -m app.cli seed-demo
uv run uvicorn app.main:app --log-config app/logging.json --host 0.0.0.0 --port 8000 --reload
```

Backend, migration, and management status logs are JSON objects on stdout for the
cluster log collector. `SCRUM_TEAM` (default `digital`) and `APP_NAME` (default
`x-locale`) set the organization and service fields. Timestamps use the process's
local timezone. Health-check access logs are suppressed, and other access logs
omit query strings to keep API keys and OAuth codes out of logs. Keep
`--log-config app/logging.json` when launching Uvicorn so reload and worker
supervisor logs use the same format.

**Terminal 2 — frontend:**

```bash
cd frontend
npm install
npm run dev
```

- Dashboard: http://localhost:5173
- API docs: http://localhost:8000/docs
- Auth: Microsoft Entra SSO (work or personal). Set `AUTH_DEV_BYPASS=true` with empty `OIDC_*` for a local Dev User
- Demo API key (CLI): `demo-api-key-change-me`

The API, `seed-demo`, and Alembic exit if `DATABASE_URL` is missing or is not a Postgres URL. `seed-demo` still runs when `AUTH_DEV_BYPASS=false`. It exits when OIDC is configured or `ENV=production` unless you pass `--allow-production`. `--force` only recreates Demo App.

### Native Postgres

Install PostgreSQL 16 with a UTF-8 encoding. Any collation works (see [Database collation](#database-collation)), so the `main` cluster that Debian and Ubuntu create on install is fine:

```bash
sudo -u postgres pg_ctlcluster 16 main start
sudo -u postgres createuser -d xlocale
sudo -u postgres psql -c "ALTER USER xlocale PASSWORD 'xlocale'"
sudo -u postgres createdb -O xlocale -T template0 xlocale
sudo -u postgres createdb -O xlocale -T template0 xlocale_test
```

`xlocale` is a `CREATEDB` role, not a superuser. `TEST_DATABASE_URL` points at `xlocale_test`. That database is the bootstrap connection for `CREATE DATABASE` and `DROP DATABASE`. The harness connects to it, not to the `postgres` database, so this role does not need access to `postgres`.

Use the URLs in `.env.example`.

### Database collation

The database may use any collation, for example `en_US.UTF-8` (production) or ICU. Backend CI runs the suite on libc `C`, `C.UTF-8`, and `en_US.UTF-8`, plus ICU `en-US`, using Debian `postgres:16` (Alpine's libc locales sort by bytes like C, so they would not count as `en_US.UTF-8`). Migrations `u0a38e9f1234` and `v1b49f0a2345` set `COLLATE "C"` on `strings.key`, `strings.published_key`, `modules.slug`, `tags.name`, and `projects.slug`. Those columns then sort in byte order, the same as Python `sorted()`, so export and CLI pull key order is identical on every server. Their indexes also stop depending on the OS collation rules, which can change on a glibc upgrade. Other text columns (source text, translations, labels, project names) keep the database collation, so `ILIKE` search folds non-ASCII case (`Đăng` matches `đăng`) on a non-C database.

Check the columns with:

```sql
SELECT table_name, column_name, collation_name
FROM information_schema.columns
WHERE (table_name, column_name) IN
  (('strings', 'key'), ('strings', 'published_key'), ('modules', 'slug'), ('tags', 'name'),
   ('projects', 'slug'));
```

Each row must show `C`. `test_identifier_columns_use_collation_c` asserts the same.

## Quick start (full Docker stack)

```bash
cp .env.example .env
docker compose up --build
```

- Dashboard: http://localhost:5173
- API: http://localhost:8000
- Entrypoint runs `python -m app.cli migrate` then seeds the Demo App

Production (single origin, SPA served by FastAPI):

```bash
# Effective DATABASE_URL must use postgres:5432/xlocale and match POSTGRES_PASSWORD.
export SECRET_ENABLE=true
export X_LOCALE_SECRET_ID=x-locale/production
export AWS_DEFAULT_REGION=us-east-1
export POSTGRES_PASSWORD='same-as-DATABASE_URL-in-the-secret'
docker compose -f docker-compose.prod.yml up --build
```

## Health checks (SIT and production)

Use the same paths on each environment's host. Both accept unauthenticated `GET`
requests and send `Cache-Control: no-store`:

| Probe | URL | Healthy | Unhealthy |
|-------|-----|---------|-----------|
| Liveness | `https://<host>/healthcheck/liveness` | `200`, `{"status":"ok"}` | A failed HTTP check means the app cannot respond |
| Readiness | `https://<host>/healthcheck/readiness` | `200`, `{"status":"ok"}` after a database `SELECT 1` | `503`, `{"status":"not_ready"}` if the database query fails |

Configure infra
to restart an instance when liveness repeatedly fails and remove it from traffic
when readiness fails. Readiness checks database connectivity; migrations run
before the production server starts. It does not check Microsoft sign-in or AI
services. Allow time for migrations during startup and set HTTP probe timeouts.

Locally, use `http://localhost:8000` as the host. The Vite dev server also proxies
`/healthcheck` to the backend, so these paths work on `http://localhost:5173`.
Existing `/health` and `/api/health` endpoints remain basic process checks.

## CLI

`loc` runs on Node.js 18+ on macOS and Linux. Obtain the newest **loc for Node.js**
archive (`x-locale-cli-<version>.tgz`) and checksum from your team's release channel,
or build it locally from `cli-js/` with `npm pack`. From the directory containing the
archive, substitute the package version for `0.3.0`.

```sh
shasum -a 256 -c x-locale-cli-0.3.0.tgz.sha256
npm install -g --offline ./x-locale-cli-0.3.0.tgz
loc --version
```

From your project root, run `loc init` with a project API key from Project
Settings. Skip initialization if you already have `.x-locale/config.yaml`.

```sh
loc push                 # Upload new source keys as drafts (skips existing)
loc push --overwrite     # Also overwrite differing existing draft strings (confirms first)
loc pull                 # Download draft source and all translations
loc pull --publish --output-dir ./build/locales  # Published snapshot for CI
```

Use `loc push --dry-run` or `loc pull --dry-run` to preview changes. Plain
`loc push` only creates new keys and never overwrites existing remote drafts;
edit existing copy in the dashboard or pass `--overwrite` (`--overwrite --force`
in CI). Review and publish the resulting batch in the dashboard.

**Upgrading to 0.3.0** — Both `loc push` and `loc pull` are now completely
stateless (no `.x-locale/push-index.json`, `.x-locale/history/`, or pull
inventory files). Plain `loc push` is additive-only (use `loc push --overwrite`
to update existing remote drafts), and `loc pull` overwrites matching local
locale files directly (use `--dry-run` and Git to inspect or revert changes).
The backend enforces minimum CLI version `0.3.0` (`X-CLI-Version`, returning
HTTP `426 Upgrade Required` to older CLIs on `sync-state` and `strings/import`
so outdated clients cannot overwrite remote drafts). If upgrading from 0.1.x,
also update production CI pulls to `loc pull --publish`. See the
[CLI guide](cli-js/README.md) for migration, file safety, and offline installation.

## Auth

| Mode | How |
|------|-----|
| UI (session) | Microsoft Entra ID via Authlib (`OIDC_*`). `AUTH_DEV_BYPASS=true` mints a local Dev User only when OIDC is **not** configured |
| CLI / runtime | Project API key via `X-API-Key` header |

Projects are listed only for members (`admin` or `editor`). A non-member gets 404.
An API key is a project-scoped catalog credential, not a membership role.
Create and rotate keys under **Project → Settings**.

### Microsoft Entra ID (work + personal)

x-locale uses the **`/common`** v2 endpoint so both **work/school** and **personal** Microsoft
accounts (Outlook, Hotmail, Xbox) can sign in. That also allows work accounts from
**any** Entra tenant, not only yours.

1. Copy `.env.example` to `.env` and set:

   ```
   AUTH_DEV_BYPASS=false
   OIDC_ISSUER=https://login.microsoftonline.com/common/v2.0
   OIDC_CLIENT_ID=<application-client-id>
   OIDC_CLIENT_SECRET=<client-secret>
   OIDC_REDIRECT_URL=http://localhost:5173/api/auth/callback
   ```

   For production (SPA served by FastAPI on port 8000), use
   `OIDC_REDIRECT_URL=https://<your-host>/api/auth/callback` (or `http://localhost:8000/api/auth/callback` locally).

2. Create an app registration in [Entra ID → App registrations](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade):
   1. **New registration**, name e.g. `x-locale`
   2. Supported accounts: **Accounts in any organizational directory (Any Microsoft Entra ID tenant - Multitenant) and personal Microsoft accounts**
   3. Platform: **Web** (confidential/server-side — not SPA)
   4. Redirect URIs (exact match):
      - `http://localhost:5173/api/auth/callback` (local Vite)
      - `http://localhost:8000/api/auth/callback` (optional, API-only / prod-compose)
      - your production HTTPS callback when you have it
   5. **Certificates & secrets** → New client secret → `OIDC_CLIENT_SECRET`
   6. Overview → **Application (client) ID** → `OIDC_CLIENT_ID`
   7. Token configuration → optional ID-token claim **email** (x-locale still falls back to UPN / `preferred_username`)
   8. API permissions: delegated Microsoft Graph `openid`, `profile`, `email`

   `http://localhost` redirects are allowed for development. If the app was first created as single-tenant, switch **Authentication → Supported account types** (or manifest `signInAudience` to `AzureADandPersonalMicrosoftAccount`) and keep `OIDC_ISSUER` on `/common`, not `{tenant-id}`.

3. Start backend then frontend, open http://localhost:5173 → **Continue with Microsoft**.

Logout clears the x-locale session cookie only (you stay signed into Microsoft). Do not
commit client IDs or secrets.

## Concepts

- **Project references** use a permanent slug in browser URLs and new CLI configs. The API accepts either the slug or an existing project UUID in `/api/projects/{project_id}` paths; UUIDs remain the internal database identity.
- **Modules** group strings for lazy-loaded bundles. Project `layout` (`flat` \| `modular`) controls export/CLI shape. File keys are stored as-is (dots are not a module prefix). Flat import never creates modules; modular Excel uses full slugs mapped in its hidden `_meta` sheet (legacy workbooks without mappings use sheet names), and CLI uses folders. When renaming or copying an Excel worksheet, update or add its `module_slug:<sheet name>` mapping with a distinct full module slug. See [Excel import compatibility](docs/import-performance.md).
- **Translation context** is optional plain text in Project Settings and module create/edit forms, capped at 500 characters each. AI translation combines project context, the string's module context, and its description in that order. These are mandatory translator instructions for tone, terminology, and wording. Blank context clears the setting. Context changes affect future AI requests only; they do not publish or change export, Excel metadata, or CLI sync.
- **Translation memory** offers up to three exact or similar published translations before AI generation. Choose **Previously published → Use**, then Save as draft or publish. Selected cells skip AI; Smart QA remains advisory and selections never publish automatically. See [matching and deployment](docs/translation-memory.md), including the required `pg_trgm` migration.
- Each string stores a publication status of `draft` or `public`. The Strings page groups rows by **Draft**, **Published**, **Changed**, **Deleting**, and **Deleted**. **Needs publish** shows drafts, edits to public strings, and queued removals. Edits stay on the working copy. `stage=public` export / `loc pull --publish` uses the last published snapshot until you publish again. Untranslated published locales export as empty. Deleting a draft hides it immediately, including after unpublishing. A public key stays on production until you publish its removal. Restore deleted strings from the Deleted view.
- **Shared editing:** the string dialog sends only changed fields and locales, with their original values in `expected`. Unrelated edits merge; competing changes return `409` with `detail.code=stale_editor_save`, conflicting field names, and the current string. No part of a conflicting save is applied. The dialog retains input and lets you use the latest conflicting values or keep your changes for another checked save. PATCH accepts an `expected` object matching the changed fields; locale PUT accepts the original text as `expected` (empty text is `""`). Comparisons and writes share a transaction with row locks. Existing API callers that omit `expected` retain unconditional write behavior.
- **Tags** enable batch selection (e.g. publish everything tagged `release-1.4`).
- **Activity log** records string content changes (keys, source, translations, publish/delete), not modules, tags, project settings, or API keys. Undo reverts a bulk import/translate/publish batch; History restores an older working copy of one string. **Review this batch** opens the catalog at `?batch_id=` for import, Excel import, and translate cards. That filter AND-composes with the other string filters and, unlike the default catalog, includes soft-deleted members of the batch. No catalog filter is dropped when `batch_id` is set.

More detail: [docs/](docs/).

### CLI push batch review

Follow the review link from `loc push` or open **Activity → CLI push → Review this batch**. The batch
workspace shows the pushed strings, their working translations, and their
published values. A Translate → Review → Publish stepper tracks the workflow.
Click **Translate all** to regenerate every project target language for review,
including existing text. Generated results and manual edits
stay temporary in this workspace. **Save as draft** saves reviewed translations to
the working copy without changing public exports. **Publish batch** saves and
publishes the whole batch in one transaction. Both actions show a success toast
and keep you on the batch screen; **View in Strings** opens the catalog filtered
to this CLI push batch. Leaving or reloading discards only unsaved progress.

This is the default workflow for new CLI push batches, with no automation setting.
Older import batches retain their catalog review links. Deleted and pending-delete
strings are excluded from this workspace. Competing edits require renewed review;
generation or save failures never publish content.

### Add many (paste JSON)

**Strings → Add many** follows the single-string editor flow for up to 100 keys:
paste a flat JSON object, choose the language it is written in (source or any target),
module, and tags, then **Preview** lists every pasted string as **New** or **Update**
with its translations. **Generate with AI** fills only empty languages, so pasted or
already-reviewed translations are kept; edit any cell inline. Nothing is written until
**Save as draft** (working copy only; public content unchanged) or **Review & publish**,
which shows the complete proposed public content of every pasted string before
**Publish** saves and publishes them in one transaction. Closing first asks before
discarding. Each save is one undoable `import` audit batch; a catalog change made
elsewhere after the preview rejects the save, refreshes the list, and keeps your edits.
Larger files stay on Import / Export.

### String filters

The strings list, filtered publish preview, and filtered batch actions share the
same predicates. Filters compose with AND; a missing-any group uses OR across
its candidate locales. Complete EN with missing FR, or complete EN with
missing-any across EN and FR, are valid combinations.

Contradictory filters return HTTP 400 with a detail message naming the conflicting
fields: a specific `module` (`module_id` in JSON filters) with
`unassigned_module=true`, a specific `tag` (`tag_id` in JSON) with
`untagged=true`, missing and complete for the same locale, or
`missing_any=true` with complete for the sole configured target locale.
False flags do not create these conflicts. Explicit non-empty `string_ids`
continue to take precedence over a supplied filter.

Missing, complete, and AI confidence filters use the same SQL-trimmed, non-empty
translation predicate. Empty and space-only values count as missing and are
excluded from confidence matches. Confidence thresholds are inclusive and
unscored translations are excluded.

**Updated** filters the string row's `updated_at` (translation-only edits also
bump it). The grid uses the same Sentry-style time control as Activity: presets
(`1h`–`90d` in the URL as `period`) or a custom `since`/`until` range. Only
`since` and `until` are sent to the API; presets are recomputed in UTC on each
request. Legacy bookmarks with `updated_within_days=7` or `30` still work. Filter
state persists in browser URLs; Clear resets filters while retaining the page
size. The time control's own Clear removes only time params.
New custom calendar ranges cover full days in the browser's local timezone and
store explicit UTC timestamps, including the final day's last microsecond.
Legacy date-only bookmarks still represent full UTC days.

**Translate missing** honors all active grid filters across queue pages. It
captures the filters and relative time cutoff when review opens, reusing that
window for paging and post-save refreshes. Reopening review captures a fresh
window. The queue includes matching live strings with empty cells in the
requested locales. A Complete filter can produce an empty queue when no other
target locale is missing.

Finish in the same dialog: **Save as draft** writes the working copy only (public
strings keep their published snapshot). **Review & publish** freezes the changed
rows on the current page and shows the full proposed public state of each string,
including pending edits in other locales and locales that would export empty;
**Publish** there saves and publishes exactly those strings in one transaction, with
no second confirmation. Generation never saves. Saving or publishing keeps the
dialog open and reloads page one of the same queue. If that reload fails, **Retry**
loads the queue again. **View changes** in the dialog opens the latest saved batch
in Strings (`?batch_id=`) and asks before discarding any edits on the current page.
When the queue is empty, **Done** returns to the catalog with its search, filters,
and sort. The catalog moves to the last valid page if the current page is out of
range after refresh.

## Development

Import performance and compatibility: [docs/import-performance.md](docs/import-performance.md).

```bash
# Backend tests. TEST_DATABASE_URL must be Postgres and must differ from DATABASE_URL.
cd backend && uv sync --all-extras && uv run pytest

# Frontend typecheck + build
cd frontend && npm run build

# CLI tests from the repository root
npm ci --prefix cli-js
npm test --prefix cli-js
# Live API tests also require PostgreSQL and the backend environment
uv run --project backend --extra dev python -m pytest cli-js/e2e

# Regenerate OpenAPI types (backend must be running)
cd frontend && npm run gen:api
```

Translation QA uses `icu-messageformat-parser==0.1.0` (the FormatJS parser).
That release has wheels for Linux (`manylinux_2_28` x86_64 and aarch64, which
covers `python:3.14-slim`) and macOS only: there is no Windows wheel and no
source distribution, so `uv sync` on Windows cannot install the backend. Plural
categories come from `babel==2.18.0` (CLDR).

## Environment

See [.env.example](.env.example). Notable vars:

For production configuration stored in AWS Secrets Manager, see
[the Pydantic AWS settings guide](docs/aws-secrets-manager.md). Set
`SECRET_ENABLE=true` and `X_LOCALE_SECRET_ID` to a secret name or full ARN. The backend loads its JSON
once at startup through Pydantic's built-in AWS source. Settings precedence is
constructor arguments, environment, `.env`, AWS, file secrets, then defaults.
Explicit empty values also override AWS. `SECRET_ENABLE` defaults to false; when
disabled, a configured secret ID is ignored and no AWS calls are made. When enabled,
a missing secret ID aborts startup.

The AWS SDK resolves region and credentials through its normal chain; configure
`AWS_DEFAULT_REGION` or an AWS profile. Application `AWS_REGION` does not control
retrieval. Configuration is checked before migrations; the old ARN file mount is
no longer supported. For AWS with `docker-compose.prod.yml`, export the enable flag,
selector, SDK region, and `POSTGRES_PASSWORD`. The effective `DATABASE_URL` must
use host `postgres`, user `xlocale`, database `xlocale`, and that same password.

Generate a signing secret with `python -c 'import secrets; print(secrets.token_urlsafe(32))'`.
Set the same value on every instance. Rotating it invalidates existing signed sessions;
replace short or example values before upgrading.

| Var | Purpose |
|-----|---------|
| `X_LOCALE_SECRET` | Signs session JWTs. Use a random value of at least 32 UTF-8 bytes; known placeholders and shorter values are rejected when OIDC is configured or `AUTH_DEV_BYPASS=false`. AWS mode enforces this even with the bypass active. |
| `SESSION_COOKIE_SECURE` | Set `true` when browsers reach the app over HTTPS (or rely on an `https://` `OIDC_REDIRECT_URL`). |
| `AUTH_DEV_BYPASS` | Local Dev User when OIDC is unset. Ignored once `OIDC_*` is filled |
| `OIDC_ISSUER` | Entra discovery base (`https://login.microsoftonline.com/common/v2.0`) |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | Entra app registration credentials |
| `OIDC_REDIRECT_URL` | Must match a Web redirect URI in Entra (`http://localhost:5173/api/auth/callback` for Vite) |
| `X_LOCALE_DEMO_API_KEY` | Seeded demo project key |
| `WEB_CONCURRENCY` | Production Uvicorn workers per backend instance (default 4). |
| `DB_POOL_SIZE` / `DB_MAX_OVERFLOW` | Per-worker PostgreSQL pool size and temporary overflow (defaults 3 and 4). |
| `POSTGRES_MAX_CONNECTIONS` | PostgreSQL connection limit in production Compose (default 150). |
| `DEFAULT_BASE_LANGUAGE` | Default for new projects (`vi`) |
| `ACTIVITY_RETENTION_DAYS` | Delete activity rows older than N days (default 90; 0 = keep forever). Run `python -m app.cli prune-activities` on a schedule. Drops old feed/history, not strings. |
| `JOB_RETENTION_DAYS` | Automatically prune completed and failed jobs older than N days based on completion time (default 30, 0 = keep forever). |
| `JOB_SHUTDOWN_TIMEOUT_SECONDS` | Time to drain accepted background jobs and stop job recovery during application shutdown (default 15 seconds). |
| `OPENAI_API_KEY` | OpenAI key or gateway virtual key; required only for real AI translation. |
| `OPENAI_MODEL` | Model accepted by the endpoint (default `gpt-6-luna`). |
| `OPENAI_BASE_URL` | Optional API base URL; empty uses the SDK's normal OpenAI endpoint. |
| `OPENAI_TIMEOUT_SECONDS` | Per-attempt read, write, and pool timeouts (default 60 seconds). Connections also have a five-second cap. |
| `OPENAI_MAX_OUTPUT_TOKENS` | Positive output-token limit per request (default 16000). |
| `OPENAI_REASONING_EFFORT` | Responses API `reasoning.effort`: `none`, `low`, `medium`, `high`, `xhigh`, or `max`. API default is `medium`; x-locale default is `none`. |
| `AI_TRANSLATE_BATCH_SIZE` | Positive source-item count per request (default 20). |
| `AI_TRANSLATE_MAX_WORKERS` | Positive concurrent-batch limit per translation operation (default 5). |
| `AI_SHUTDOWN_TIMEOUT_SECONDS` | Time to wait for active model operations before closing the shared client (default 5 seconds). |

Two overlapping four-worker instances can use up to 56 pooled connections with
the defaults. Size PostgreSQL for all overlapping workers plus import handoffs,
job ownership and progress, migrations, and other database clients. Production
Compose allows 45 seconds for container shutdown (`BACKEND_STOP_GRACE_PERIOD`),
including up to 20 seconds for Uvicorn requests
(`UVICORN_TIMEOUT_GRACEFUL_SHUTDOWN`) followed by the two application shutdown
deadlines. Requests already admitted for database work keep their sessions until
their workers finish or the process exits. Requests to start new background jobs
receive HTTP 503 once the job drain begins. Compose uses an init process to
forward termination signals to Uvicorn, including when running one worker. When
starting the production image directly with Docker, use `--init`.

The job maintenance migration builds its indexes in one transaction. Reads from
`jobs` can continue during a normal build, and writes to `jobs` wait for it to
finish. For a large existing jobs table, schedule the upgrade during low traffic.

AI translation uses the official OpenAI Python SDK's Responses API and strict
structured output with an object root (`{"items": [...]}`). Sampling retains model
defaults; `reasoning.effort` defaults to `none` via `OPENAI_REASONING_EFFORT` (override to `low`–`max` when needed).
Translation context guides glossary, tone, mandatory
translator notes, and placeholder preservation. Confidence is clamped to 0–100.

Each batch gets one generation and at most one gap-filling generation for missing
cells. Remaining gaps are omitted. Refused, incomplete, invalid, or failed requests
fail the entire operation without saving translations from successful batches.
AI translation never publishes; public snapshots are unchanged.

The OpenAI client shares a connection pool within each process. On shutdown the
application waits up to `AI_SHUTDOWN_TIMEOUT_SECONDS` for active operations. If
any remain, it logs a warning and leaves the client open until process exit.

`OPENAI_TIMEOUT_SECONDS` applies to each attempt's read, write, and pool waits.
Connections use the same timeout capped at five seconds. The SDK retries eligible
failures up to twice. Retries and gap filling can extend total operation duration.
Worker limits apply per operation and multiply across simultaneous operations and
server processes.

### Migrating AI configuration

Replace `BEDROCK_MODEL_ID` with `OPENAI_MODEL` using an endpoint model name such as
`gpt-6-luna`, and replace `BEDROCK_MAX_TOKENS` with `OPENAI_MAX_OUTPUT_TOKENS`.
Remove `BEDROCK_OUTPUT_MODE` and `BEDROCK_JSON_SCHEMA_STRICT`; strict structured
output is always used. Set `OPENAI_API_KEY`. No database migration or public API
change is required. Deploy the new settings with the release, restart the backend,
and verify health checks and stub-mode translation. Automated tests never call
live models.

Leave the gateway URL empty until one is selected. Before enabling a gateway,
verify its model name, Responses endpoint, and native strict-schema support using
the actual `TranslationsResponse` schema through `responses.parse()`.

Keep batches at 20 items and five workers until representative benchmarks compare
20/30/40 items for duration, completeness, truncation, rate limits, and token usage.
Global limits, shared queues, token-aware batching, stronger placeholder/ICU checks,
and confidence calibration are separate follow-up work.

See the [OpenAI structured output guide](https://developers.openai.com/api/docs/guides/structured-outputs).
