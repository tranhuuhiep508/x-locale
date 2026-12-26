# loc for Node.js

This TypeScript CLI uses Commander.js and runs on Node.js 18+ on macOS and Linux.
The release archive includes all runtime dependencies.

## Install globally (recommended)

With Node.js 18+ and npm installed, obtain the newest **loc for Node.js**
`x-locale-cli-<version>.tgz` archive and its `.sha256` checksum from your
team's release channel (or build the archive locally with `npm pack` — see
[Build the package](#build-the-package)) and place them in `~/Downloads`. The
same package works on macOS and Linux. Use the package version in these
commands.

```sh
cd ~/Downloads
shasum -a 256 -c x-locale-cli-0.3.0.tgz.sha256
npm install -g --offline ./x-locale-cli-0.3.0.tgz
loc --version
loc --help
```

## Install from an offline package

If your proxy blocks npm or you have no internet access, use the same archive
with `--offline`. It includes all runtime dependencies.

```sh
npm install -g --offline ~/Downloads/x-locale-cli-0.3.0.tgz
loc --help
```

### Install without admin rights

Install in your home directory. The PATH change applies
to the current terminal. Run `command -v loc` to check which version is active.

```sh
npm install -g --offline --prefix "$HOME/.local/loc-node" ~/Downloads/x-locale-cli-0.3.0.tgz
export PATH="$HOME/.local/loc-node/bin:$PATH"
command -v loc
```

If you previously installed `loc` with pip or uv, remove the old installation
with the same package manager or put the npm bin directory first on your
`PATH`. Check `loc --version` for the Node.js runtime before continuing.

## Use in a project

Get a project API key from **Project Settings → API keys & CLI**. Run these
commands from your project root. Skip initialization if already connected.

```sh
loc init              # Enter the server URL, key and output directory
loc push              # Upload new source keys to the dashboard as drafts
loc push --overwrite  # Also update differing existing draft strings (confirms first)
loc pull              # Download the working copy in all languages, including source
```

If your repository has no locale files yet, start with `loc pull`. If you
already have files, preview uploads with `loc push --dry-run`. Follow the
review link in the push output to translate, review and publish in the dashboard.

### Push new keys safely

Plain `loc push` is stateless and **additive-only**: it asks the server which
keys already exist, uploads only brand-new source keys as drafts, and skips
existing keys without overwriting remote edits. Switching to an older Git
branch or restoring older locale files will never overwrite remote drafts.

- **Edit existing copy in the dashboard**, then run `loc pull` to bring changes
  back to your workspace.
- **Need to push edits to existing keys from local files?** Run
  `loc push --overwrite`. The CLI downloads the current base-language draft,
  shows a `Remote` vs `Local` preview of differing keys, and asks for
  confirmation (`Continue? [y/N]`) before uploading only new and changed keys.
  Pass `loc push --overwrite --force` in non-interactive scripts or CI.
  (`--force` on push requires `--overwrite`.)
- **Deleted or pending-delete keys** on x-locale are skipped with a warning and
  never restored, even with `--overwrite --force`. Restore them in the
  dashboard if needed, or remove them from local files.
- **Published-only keys** whose draft key was renamed or moved on x-locale
  (while the old key is still live in the published snapshot) are reported by
  the server and skipped with a warning so they are not recreated in the draft.
- Push never publishes, deletes remote strings, modifies local JSON files,
  uploads target languages, or sends `_unassigned`. Each module must use a
  distinct source file.

### Download safely

```sh
loc pull --dry-run     # Preview file changes and Local vs Remote diffs
loc pull               # Download draft source and translations (overwrites local files)
loc pull --publish     # Download last published source and translations
```

Both downloads are **stateless** and include all current project languages,
including newly added targets. `--publish` only reads a snapshot; it never
publishes content. Missing published translations export as empty strings.

Pull rewrites whole JSON files atomically in canonical key order, overwriting
matching valid local locale files directly (use `loc pull --dry-run` to preview
`Local` vs `Remote` diffs and Git to inspect or revert local edits). Stale files
for current project languages in removed or unpublished modules (and disabled
`manifest.json`) are pruned automatically; files for languages removed from
project settings stay in place for manual or Git cleanup.

Pull still guards structural hazards: malformed or unreadable JSON files,
unrecognized `manifest.json` files, and stale symlinks prompt for confirmation
(or require `--force` in non-interactive runs). Use a separate build directory
(`--output-dir ./build/locales`) for CI `--publish` outputs to keep working
files untouched.

Use unique JSON keys and valid module folders. Module names start with a
lowercase letter and contain lowercase letters, digits, underscores and hyphens.
Linked module directories must resolve inside the output directory. Path,
alias, duplicate source key and base-language checks still apply with `--force`.

### Minimum CLI version (`0.3.0`)

Every request sends `X-CLI-Version: <version>`. The backend rejects API-key
calls to `GET /sync-state` and `POST /strings/import` from CLI versions older
than `0.3.0` (or missing `X-CLI-Version`) with HTTP `426 Upgrade Required` so
outdated CLIs cannot accidentally overwrite remote drafts. Read-only
`GET /api/bootstrap`, `GET /export`, and `GET /translations.json` endpoints
remain accessible with `X-API-Key` alone.

### CI and automation

Set `X_LOCALE_API_KEY` through your CI secret store and use a clean build directory.

```sh
loc init -y -u https://your-server
loc pull --publish --output-dir ./build/locales
```

- `--dry-run` previews changes without updating local files or remote translations.
- `--overwrite` on push also updates existing remote draft strings whose local text differs.
- `--force` skips the confirmation prompt on `loc push --overwrite` or overrides malformed files, unrecognized manifests, and stale symlinks on `loc pull`.
- `--json` emits one document on stdout. On `loc push --overwrite`, differing existing keys are
  listed in `overwrites` with `local` and `remote` values. Treat logs as sensitive.
- `--quiet` suppresses routine output. `--verbose` lists keys. Use `NO_COLOR` or `--no-color` to disable color.
- Piped commands, `--json` and `--quiet` disable prompts. Unconfirmed overwrites stop the command.

Default exit codes are 0 for success, 1 for operational failure and 2 for usage
errors. With `--json` or `--detailed-exit-codes`, configuration or authentication
errors return 3, network or server failures return 4, and unconfirmed overwrites
or unsafe operations return 5.

The client supports `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`.
Proxy addresses can include a scheme or use `host:port` (HTTP by default).
The two-minute request timeout also covers establishing a proxy tunnel.
For TLS inspection, set `SSL_CERT_FILE` to an approved PEM CA bundle or
`NODE_EXTRA_CA_CERTS` to additional trusted roots before starting Node.
Certificate verification stays enabled. Use `XLOCALE_WEB_URL` for a separate
review site and `X_LOCALE_JOB_TIMEOUT` to change the 1800-second job wait.

## Project configuration

`loc init` discovers the project and writes `.x-locale/config.yaml`. This
example uses an environment key.

```yaml
api_url: http://localhost:8000
project_slug: demo-app
output_dir: ./locales
layout: modular
base_language: vi
manifest: true
```

A key entered in the wizard is saved locally and takes precedence over the
environment. Environment keys stay out of the config. Keep `.x-locale/` out of
Git if it contains a saved API key (it stores only `config.yaml` and an
ephemeral `workspace.lock`; legacy state files from older CLIs are ignored). Use
`loc init --web-url <url>` when the dashboard and API have different origins.
Reinitialize to refresh project layout and base language. Changing servers
requires a fresh credential.

Flat projects use files such as `locales/vi.json`. Modular projects use
`locales/auth/vi.json` with unchanged keys and an optional `manifest.json`.
Pull places strings without a module under `_unassigned/`.

### Upgrade from 0.1.x

**Before upgrading CI, add `--publish` to production pulls.** Saved `stage` and
`locales` settings are ignored immediately. A saved public stage produces a
warning on plain pull. Reinitializing removes both settings.

| Previous usage | Use in 0.3.0 |
|---|---|
| `loc sync` | Run `loc push` and `loc pull` separately |
| `loc status`, `loc diff` | Preview each direction with `--dry-run` |
| `loc doctor`, `loc config` | Check the initialization summary and command errors |
| `loc version` | `loc --version` |
| `loc pull --stage public` | `loc pull --publish` |
| `--stage draft`, `--locales`, `--targets-only`, `--all` | Plain pull downloads all draft languages |
| `--base-language`, `--layout`, `--full` | Setup discovers settings; plain push adds new keys and `--overwrite` updates existing |

### Using an existing config

Use one plain YAML merge key (`<<: *defaults`) per mapping. To combine defaults,
use a sequence such as `<<: [*project, *shared]`. Explicit settings override
merged defaults. Duplicate keys and unsupported tags such as `!!merge [<<]`
stop the command before it contacts the server.

If `loc pull` reports `Invalid project_slug. Expected text.` or a similar
error, check the named field in `.x-locale/config.yaml`. The Node CLI reads
unquoted `y`, `Y`, `n` and `N` as YAML booleans. Quote those values when
they represent text. For example, a project named `y` with output folder
`n` can use these settings.

```yaml
project_slug: "y"
output_dir: "n"
manifest: true
```

Keep actual booleans such as `manifest` unquoted. Save the file and rerun
`loc pull`. You can keep the existing config and skip `loc init`.

## Build the package

One teammate with npm registry access can build the archive from the repository
root and share it through an approved channel. The same file works on macOS
and Linux.

```sh
cd cli-js
npm ci
npm pack
```

`npm pack` compiles the TypeScript modules and creates `x-locale-cli-0.3.0.tgz`
in `cli-js/`. To bump the package version before building a new archive, run
`npm version patch --no-git-tag-version` in `cli-js/` and commit both package
files.

## Develop and test

Run these commands from the repository root. The TypeScript compiler emits
ES modules from `cli-js/src/` into `cli-js/dist/`. Use the absolute path to
`dist/loc.js` to run a development build in another project.

```sh
npm ci --prefix cli-js
npm run typecheck --prefix cli-js  # Check types without writing files.
npm run build --prefix cli-js
node cli-js/dist/loc.js --help
npm test --prefix cli-js           # Rebuild and run the command tests.
uv run --project backend --extra dev python -m pytest cli-js/e2e
```

The Node tests use loopback servers and OpenSSL. The [end-to-end tests](e2e/)
use the backend's pytest environment to start a live API and invoke the built
Node CLI. They use `DATABASE_URL` to connect to PostgreSQL and require a role
that can create and drop temporary databases.
