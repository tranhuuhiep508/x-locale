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

Run commands from your project root. If you already have a
`.x-locale/config.yaml`, you can skip initialization.

```sh
loc --version                  # Check the Node CLI and runtime versions
loc init                       # Discover the project and choose a pull stage
loc doctor                     # Check access, configuration and local files
loc config                     # Inspect effective settings with the key redacted
loc status                     # Compare source strings at the configured stage
loc status --all               # Include every configured locale
loc diff --locales ja          # Inspect translation text, including previous values
loc push --dry-run             # Preview the source upload
loc pull --dry-run             # Preview file writes, removals and local edits at risk
loc sync --dry-run             # Preview the upload and projected download together
loc sync                       # Upload drafts, then fetch and verify the actual export
```

### Review draft changes

Apply migration `x3d61b2c4567` and deploy the backend before upgrading to
CLI 0.2.0. Older clients can still create keys and resend identical values.
The server rejects their whole batch if it would change an existing value.
The new CLI stops if the backend lacks versioned draft exports or checked
imports. Pulls work independently of this change.

```sh
loc diff --stage draft         # Compare local source with the live working copy
loc push --dry-run             # Preview the batch without saving it
loc push                       # Review and confirm in a terminal
```

Every push compares local source files with the live draft, even when the
configured download stage is public. The index records the last agreed text
for each key. It cannot authorize an overwrite, including after a branch switch.

1. New keys are included automatically. Identical values are skipped. When
   only the remote text changed, push preserves it and suggests a pull.
2. Review the numbered list of local edits. Choose `a` for all, enter numbers
   or ranges such as `1,3-5`, or press Enter or `s` to skip the group. Differences
   without a trusted baseline appear in a separate list with the same controls.
3. Resolve each conflict separately. Choose `l` to upload the local text or
   Enter or `s` to defer it. Push never edits your source files. To take the
   remote version, edit manually or preview `loc pull --stage draft --dry-run`.
4. Confirm selected overwrites once with `y`. Enter at the final prompt cancels
   the entire batch, including new keys. Use `q` at any prompt to cancel. If
   only new keys remain, they upload without a final prompt.

The server checks each selected key’s identity, revision and source text.
Replacing a string or editing its source and changing it back during review
rejects the whole batch with HTTP 409. Target-only edits and remote changes
to skipped keys can proceed independently.

Immediately before uploading, the CLI rechecks the configuration and all
base-language files it compared. An edit, file removal or new module during
review cancels the upload and any sync download, even with `--force`. Review
the current files and retry.

Non-interactive runs, `--quiet` and `--json` stop before uploading anything
when a decision is required.
`--force` never approves uploads. On `sync` it applies only to the download.

### Understand differences

`status` and `diff` compare the base language by default. Choose specific locales
with `--locales en,ja` or use `--all` for the configured selection (all project
languages when unconfigured). Use `--stage draft` to inspect changes against
the working copy. A public comparison only describes the published snapshot.

- **Ready to push** means the local source changed. A push only uploads base
  strings. It never publishes, deletes remote keys or uploads `_unassigned`.
- **Ready to pull** includes remote edits when local source still matches the
  last successful upload or draft download. Every push skips
  these keys. A missing local key can be restored with a pull.
- **Conflicts** mean both sides changed differently. Inspect `loc diff --stage draft`
  and resolve the text before confirming an upload. `loc pull --force` replaces
  the selected local files. Restrict the download with `--locales` when needed.
- **Unverified differences** occur when the CLI cannot establish a common
  baseline. Review the values before accepting an overwrite. Local edits to
  target translations cannot be uploaded by this CLI.
- **Pending removals, tombstones and previously tracked keys missing from
  the draft** block only the affected keys. Restore the string on x-locale or
  remove it from local source. Deleting a local key never deletes its remote value.

The version 2 push index advances only for successful uploads and verified
matches. Skipped, deferred and blocked keys remain visible on subsequent runs.
A missing, invalid or interrupted index requires fresh review of differences. The CLI keeps previous translation
text in private, Git-ignored files under `.x-locale/history/`. Removing that
directory loses previous text and may cause more confirmation prompts. Historical
source text is shown only when its hash matches the applicable push index.
The lock uses `/usr/bin/flock` on Linux or `/usr/bin/perl` on macOS.

### Download safely

`pull` canonically rewrites selected JSON files, including unchanged files, and
prunes stale files. It updates the modular manifest according to the config.
Locale codes for retired languages are valid selectors for cleanup. An empty
`--locales` or `--output-dir` argument is an error. Omit the flag to use your
configuration. Prefix directory names that start with a dash with `./`.
Linked module directories must resolve inside the output directory. Pull
prunes selected stale locale files there and preserves the link and its folder.
Cleanup skips folders with invalid module names and stops if a link traverses
a missing directory before `..`, even with `--force`.

```sh
loc pull --targets-only                       # Keep editable source files
loc sync --stage public                       # Push draft source, pull published targets only
loc pull --stage public --output-dir ./build/locales  # Separate production export
```

If you skip edits, defer conflicts, remove local keys or encounter blocked
keys, `sync` preserves source files and downloads only the selected targets.
With no targets selected it skips the download. A rejected upload stops sync
before any locale files are written.

Public sync always excludes source files from the download, even with
`--force`. A public pull into existing source requires confirmation. After a
public source download, pushing different text over a draft also requires
explicit consent. Prefer exporting to a separate directory.

Before overwriting unsynchronized text or malformed files, the CLI prompts
in a terminal and stops in automation unless you pass `--force` for the
download. Preview first. Path, alias,
case collision, base-language and deletion checks still apply.

Use unique JSON keys in each locale file. Push and sync reject duplicate
source keys even with `--force`. Pull treats duplicate keys as an unsafe
overwrite. Module folders must start with a lowercase letter and contain only
lowercase letters, digits, underscores and hyphens. Rename folders with
leading or trailing spaces before pushing.

`--full` keeps the default live comparison and selective upload. Push no
longer accepts `--stage` or `--locales`. Both flags on sync affect its download.
Dry runs leave local files and history unchanged. Upload previews use the
server's dry-run import for all eligible changes, including possible overwrites. Sync rechecks the export after uploading. Another
writer can still change server data between requests. If the download fails
after an upload, inspect `loc status --all --stage draft` before retrying.
If sync cannot verify the uploaded draft, the upload stays pending. Inspect
`loc diff --stage draft` and resolve any differences before retrying.

### Automation and output

Use `--json` for a single JSON document on stdout with command-specific results,
warnings and any structured error. For example, `loc status --json` includes
`project`, `stage`, `in_sync`, `summary` and `changes`. Sync reports its `push`
and `pull` separately. JSON and `--quiet` disable prompts. Use `--verbose` for
timings and longer key lists. Piped reports are plain text. `NO_COLOR` and
`--no-color` disable colors.

Check `selection.uploaded` for the keys actually saved. The same JSON object
lists `selected`, `skipped`, `deferred`, `blocked`, `remote_only`, `removed_locally`
and `orphans`. Dry runs report candidates in `changes` and leave `uploaded` empty.
Skipping ordinary edits is successful. Unresolved conflicts and blocked keys
return 1 (5 with detailed codes), even if other keys uploaded successfully.

The default exit codes remain 0 for success, 1 for differences or operational
errors, and 2 for command usage errors. Both `--json` and `--detailed-exit-codes`
opt in to this mapping.

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Synchronization differences |
| 2 | Invalid arguments |
| 3 | Configuration or authentication failure |
| 4 | Network, server or invalid response failure |
| 5 | Conflict or unsafe operation |

For CI, set `X_LOCALE_API_KEY`, initialize the config if needed with
`loc init -y -u https://your-server`, and run `loc pull` to populate the container.
Environment keys stay out of the config. A saved key takes precedence on later
commands. Reinitializing the same project preserves existing settings unless
overridden. Changing servers requires a fresh credential or an environment key.
Keep `.x-locale/` out of source control.

The client supports `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`.
Proxy addresses can include a scheme or use `host:port` (HTTP by default).
The two-minute request timeout also covers establishing a proxy tunnel.
For TLS inspection, set `SSL_CERT_FILE` to an approved PEM CA bundle or
`NODE_EXTRA_CA_CERTS` to additional trusted roots before starting Node.
Certificate verification stays enabled. Use `XLOCALE_WEB_URL` for a separate
review site and `X_LOCALE_JOB_TIMEOUT` to change the 1800-second job wait.

## Project configuration

`loc init` creates `.x-locale/config.yaml`. This example uses the local demo
project and reads the API key from `X_LOCALE_API_KEY`.

```yaml
api_url: http://localhost:8000
web_url: http://localhost:5173
project_slug: demo-app
output_dir: ./locales
layout: modular
stage: draft
base_language: vi
locales: [vi, en]
manifest: true
```

- Set `web_url` when the review site and API use different origins.
- `stage` selects the working copy (`draft`) or published snapshot (`public`)
  for downloads. Omit `locales` to fetch all project languages.
- With `layout: flat`, each locale has one file such as `locales/vi.json`.
  With `layout: modular`, each module has its own folder such as
  `locales/auth/vi.json`. Keys stay unchanged inside each file.
- Modular pulls put strings without a module in `_unassigned/`. Push ignores
  that folder. Set `manifest: true` to write `manifest.json` under `output_dir`
  on a modular pull.

### Using an existing config

Use one plain YAML merge key (`<<: *defaults`) per mapping. To combine defaults,
use a sequence such as `<<: [*project, *shared]`. Explicit settings override
merged defaults. Duplicate keys and unsupported tags such as `!!merge [<<]`
stop the command before it contacts the server.

If `loc status` reports `Invalid project_slug. Expected text.` or a similar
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
`loc status`. You can keep the existing config and skip `loc init`.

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
