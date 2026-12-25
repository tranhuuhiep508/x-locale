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
shasum -a 256 -c x-locale-cli-0.2.0.tgz.sha256
npm install -g --offline ./x-locale-cli-0.2.0.tgz
loc --version
loc --help
```

## Install from an offline package

If your proxy blocks npm or you have no internet access, use the same archive
with `--offline`. It includes all runtime dependencies.

```sh
npm install -g --offline ~/Downloads/x-locale-cli-0.2.0.tgz
loc --help
```

### Install without admin rights

Install in your home directory. The PATH change applies
to the current terminal. Run `command -v loc` to check which version is active.

```sh
npm install -g --offline --prefix "$HOME/.local/loc-node" ~/Downloads/x-locale-cli-0.2.0.tgz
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
loc init    # Enter the server URL, key and output directory
loc push    # Send changed source strings to the dashboard as drafts
loc pull    # Download the working copy in all languages, including source
```

If your repository has no locale files yet, start with `loc pull`. If you
already have files, preview uploads with `loc push --dry-run`. Follow the
review link in the push output to translate, review and publish in the dashboard.

### Resolve conflicts during push

The CLI compares your source with the last successful upload or draft download
and the current dashboard draft. It skips unchanged local text and values that
already match. It preserves dashboard-only edits. If both sides changed the
same key differently, or there is no reliable baseline, choose which text to
keep. You can resolve several strings at once, including across modules.

| Key | Action |
|---|---|
| ↑ / ↓ | Focus a string to compare previous, local and remote values |
| Page Up / Page Down | Scroll long values |
| Space | Select or deselect the focused string |
| A | Select all or clear the selection |
| L | Keep local text for the selection, or the focused string if none are selected |
| R | Take the dashboard draft for the selection or focused string |
| Enter | Review completed choices, then confirm, go back or cancel |
| Esc / Ctrl+C | Cancel review without applying changes |

For example, select two conflicts with Space, press L, then press R on the
remaining conflict. The CLI clears the selection after each decision. You can
revise any choice before confirming. Every conflict needs a decision.

After confirmation, the CLI checks the source files and remote drafts again.
It uploads safe changes and local choices in one batch. Remote choices update
only the chosen keys in your source files after a successful upload. A missing
remote value removes that key locally. If every change takes the remote value,
no upload is necessary. No full pull runs. Each module needs a distinct source
file, even with `--force`. Use regular files for remote choices, since the CLI
refuses to patch through linked source paths. A target language linked to
the source file also blocks a remote choice, even across modules.

If the upload fails, local files are left alone. If the server accepted a batch
but the local files changed during upload, inspect your edits and run
`loc push --dry-run` before retrying. Another writer can still edit a draft
between the final check and the import.

Push never publishes, deletes remote strings, uploads target languages or sends
`_unassigned`. A deleted or pending-delete key blocks upload even with
`--force`. Restore it on the dashboard or remove it from local source.

### Download safely

```sh
loc pull --dry-run     # Preview file changes and local edits at risk
loc pull               # Draft source and translations
loc pull --publish     # Last published source and translations
```

Both downloads use all current project languages, including newly added targets.
`--publish` only reads a snapshot. It never publishes content. Missing published
translations export as empty strings.

Pull rewrites whole JSON files in canonical key order and prunes stale files
for current languages. When a language leaves the project, pull also removes
its files recorded by a previous pull for this project and output directory.
Draft and published pulls share this record in `.x-locale/`. Files for removed
languages without a record, including those from older CLI versions, stay in
place. Start with a clean build directory when upgrading.

If a pull stops midway, rerun `loc pull --dry-run` to preview recovery.
The CLI checks which files were actually replaced before pruning removed
languages. Keep `.x-locale/` with the workspace. It also stores hashes of
published source keys so a later push can ask before recreating a key missing
from the draft, even when the private text history is unavailable.

Use `loc pull --dry-run` to preview deletions. Pull asks before discarding
local edits or replacing existing source with published content. Confirming
can discard unrelated unsynced edits. Resolve source conflicts during push
before pulling. Use a separate build directory to keep draft files and their
push history intact.

Use unique JSON keys and valid module folders. Module names start with a
lowercase letter and contain lowercase letters, digits, underscores and hyphens.
Linked module directories must resolve inside the output directory. Path,
alias, duplicate source key, base-language and deletion checks still apply with
`--force`.

### CI and automation

Set `X_LOCALE_API_KEY` through your CI secret store and use a clean build directory.

```sh
loc init -y -u https://your-server
loc pull --publish --output-dir ./build/locales
```

- `--dry-run` previews changes without updating files, sync history or translations.
- `--force` on push keeps local text for every conflict. On pull it accepts file overwrites.
- `--json` emits one document on stdout. Push lists differences needing a decision in
  `conflicts`, including available previous, local and remote values. Treat logs as sensitive.
- `--quiet` suppresses routine output. `--verbose` lists keys. Use `NO_COLOR` or `--no-color` to disable color.
- Piped commands, `--json` and `--quiet` disable prompts. Unresolved conflicts stop the upload.

Default exit codes are 0 for success, 1 for operational failure and 2 for usage
errors. With `--json` or `--detailed-exit-codes`, configuration or authentication
errors return 3, network or server failures return 4, and conflicts or unsafe
operations return 5.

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
Git. It contains private comparison history and the push index. Use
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

| Previous usage | Use in 0.2.0 |
|---|---|
| `loc sync` | Run `loc push` and `loc pull` separately |
| `loc status`, `loc diff` | Preview each direction with `--dry-run` |
| `loc doctor`, `loc config` | Check the initialization summary and command errors |
| `loc version` | `loc --version` |
| `loc pull --stage public` | `loc pull --publish` |
| `--stage draft`, `--locales`, `--targets-only`, `--all` | Plain pull downloads all draft languages |
| `--base-language`, `--layout`, `--full` | Setup discovers settings and push detects changes automatically |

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

`npm pack` compiles the TypeScript modules and creates `x-locale-cli-0.2.0.tgz`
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
