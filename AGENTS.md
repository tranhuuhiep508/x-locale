# AGENTS.md

x-locale — a monorepo with a FastAPI backend, a
React/Vite frontend, and the Node.js CLI `loc`. See `README.md` for the product overview
and `docs/` for the data model and draft/public workflow.

## Cloud environment instructions

`.agents/environment.json` runs `.agents/install.sh` on setup and launches the backend (`:8000`) and frontend (`:5173`) dev terminals.
`.agents/install.sh` installs `uv` (symlinked onto `/usr/local/bin`), native PostgreSQL 16 (role `xlocale`, databases `xlocale` and `xlocale_test`), backend dependencies (`uv sync --all-extras`), the Node CLI (`npm ci --prefix cli-js && npm run build --prefix cli-js`), frontend dependencies (`npm ci`), creates `.env` with `AUTH_DEV_BYPASS=true`, applies Alembic migrations, and seeds the Demo App. Do not use `docker compose` for Postgres in cloud environments. Do not re-run installs unless a tool or `node_modules` is missing.

### Services

| Service | Dir | Start (dev) | Port | Notes |
|----------|------------|-------------------------------------------------------------------------|------|-------|
| Postgres | n/a | `sudo pg_ctlcluster 16 main start` (already started by `.agents/install.sh`) | 5432 | Native PostgreSQL 16. The cluster keeps the image locale; the app does not require one. Backend CI covers C, C.UTF-8, en_US.UTF-8, and ICU en-US. Role `xlocale`, databases `xlocale` and `xlocale_test`. |
| Backend | `backend/` | `uv run python -m app.cli migrate && uv run python -m app.cli seed-demo && uv run uvicorn app.main:app --log-config app/logging.json --host 0.0.0.0 --port 8000 --reload` | 8000 | FastAPI + Postgres. `DATABASE_URL` must be Postgres. Schema via Alembic (not `create_all`). |
| Frontend | `frontend/`| `npm run dev` | 5173 | Vite; proxies `/api` → backend `:8000` (no path rewrite). |
| CLI | `cli-js/` | `node cli-js/dist/loc.js <init\|push\|pull\|sync\|status> ...` | n/a | Config-driven via `.x-locale/config.yaml`. |

Start the backend BEFORE the frontend. Vite uses `strictPort: true` on 5173.
Root `.env` is created from `.env.example` with `AUTH_DEV_BYPASS=true` when the file is missing.

### Config / auth

- Root `.env` (from `.env.example`) is shared by backend and Vite (`envDir` = repo root).
- UI auth: session cookie (`x_locale_session` JWT signed with `X_LOCALE_SECRET`). Microsoft Entra ID via `OIDC_*` (`/common` = work + personal accounts). `AUTH_DEV_BYPASS=true` mints a Dev User only when OIDC is not configured.
- CLI/runtime auth: `X-API-Key` (or `?api_key=`). Keys are hashed in `api_keys`; create them in Project Settings.
- Demo seed: `uv run python -m app.cli seed-demo` creates a Vietnamese-base modular "Demo App" with `auth`/`home`/`common` modules and key `X_LOCALE_DEMO_API_KEY`.

### Non-obvious behavior

- Translation status is `draft` \| `public` on each **string** (not per locale). The editor always writes the working copy. `stage=public` export reads the last published snapshot (`published_*` columns), not live edits. AI translate / import / CLI push never auto-publish.
- Export `stage=public` includes public strings (including pending deletes) using the published snapshot; missing target locales export as empty (no source fallback). `stage=draft` omits `pending_delete` strings.
- The Strings catalog derives `state` as `draft`, `published`, `changed`, `deleting`, or `deleted`. Use `state=draft,changed,deleting` for Needs publish. The legacy `has_unpublished_changes` field tracks snapshot differences and queued removals, so it cannot identify the whole publish queue.
- Deleting a currently public string queues `pending_delete`. Production keeps the snapshot until the removal is published. Deleting a draft sets `deleted_at` immediately, even if the draft has a historical snapshot. Unpublishing cancels a queued removal. Restore brings tombstones back as drafts.
- Translation inputs save on **blur**.
- Imports above `IMPORT_ASYNC_THRESHOLD` values (default 5000), every Excel import, and undo batches above the same count return `202 {job_id}` only when the client sends `Prefer: respond-async` (UI and CLI do). Poll `GET /api/jobs/{id}` (session or `X-API-Key` of the job's project). The import advisory lock is still the one-import-per-project guard: the request holds a session lock until the worker is waiting, then the worker holds it until the import or undo and its completed status commit together. See `docs/import-performance.md`.
- Content writes are audited via `before_flush` → `activities`. Batch/import/translate set `batch_id` for grouped revert.
- `allow_duplicate_keys` defaults to false on projects. When enabled, live keys are unique per module (Unassigned included). The internal `strings.key_policy_allows_duplicates` mirrors the project flag via a cascading composite FK; populate it in every insert path. Flat import/export rejects ambiguous keys. Disabling the setting or deleting a module must not merge colliding strings.
- Modules are always stored; project `layout` only affects export/CLI pull shape.
- `strings.key`, `strings.published_key`, `modules.slug`, `tags.name`, and `projects.slug` are `COLLATE "C"` (model and migrations `u0a38e9f1234`, `v1b49f0a2345`), so they sort like Python `sorted()` on any database collation. New identifier columns that are sorted or exported in order should use `String(..., collation="C")` too. Free text keeps the database collation. Email lookup uses `lower(email COLLATE "C")` so ASCII casefold does not follow the database locale.
- Flat export uses the stored key as-is (public export uses `published_key`). Modular export groups by module slug; keys inside each file are never prefixed.

### Frontend

UI follows the Atmosphere design system in [docs/design-system.md](docs/design-system.md). Tokens and utilities live in `frontend/src/styles.css`.

### Lint / test / build

- Backend: `cd backend && uv run pytest` (add `-n auto` to run on every core with pytest-xdist, as CI does; each worker gets its own throwaway database). Ruff available via `uv run ruff check`. Requires `TEST_DATABASE_URL`, a Postgres URL that is not equal to `DATABASE_URL`. `scripts/dev.sh` creates `xlocale_test` when Postgres is up.
- Frontend: `cd frontend && npm run build` (`tsc` via Vite) ; `npm run test` (Vitest).
- CLI: `npm test --prefix cli-js` builds and tests the Node CLI. Run `uv run --project backend --extra dev python -m pytest cli-js/e2e` for live API tests with PostgreSQL.
- E2E: `npm run e2e` (Playwright; one Postgres database per run, ports `:8001` / `:5174`, one worker; does not reuse local `:8000` / `:5173`).
- Validate backend manually: `GET /health`, `GET /api/auth/me` (session cookie, or bypass when OIDC is unset), `GET /api/bootstrap` with `X-API-Key`.
