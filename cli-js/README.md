# loc for Node.js

This TypeScript CLI uses Commander.js and runs on Node.js 18+ on macOS and Linux.
It uses the same `loc` commands, project files and server API as the
[Python CLI](../cli/README.md).
Python, uv, admin access and a build toolchain are unnecessary to run it.

## Install globally (recommended)

With Node.js 18+ and npm installed, save the [team package](#build-the-package)
in `~/Downloads`. Install it once to use `loc` from any project.

```sh
npm install -g ~/Downloads/x-locale-cli-0.1.0.tgz
loc --help
```

## Install from an offline package

If your proxy blocks npm or you have no internet access, use the same archive
with `--offline`. It includes all runtime dependencies.

```sh
npm install -g --offline ~/Downloads/x-locale-cli-0.1.0.tgz
loc --help
```

### If you lack permissions or already have a Python `loc`

Install in your home directory to keep both versions. The PATH change applies
to the current terminal. Run `command -v loc` to check which version is active.

```sh
npm install -g --offline --prefix "$HOME/.local/loc-node" ~/Downloads/x-locale-cli-0.1.0.tgz
export PATH="$HOME/.local/loc-node/bin:$PATH"
command -v loc
```

## Use in a project

Start in the project root. If `.x-locale/config.yaml` already exists, skip
`init`. Both CLIs share the config, locale JSON files, version 2 push index and
workspace lock. The lock uses the system's `/usr/bin/flock` on Linux or
`/usr/bin/perl` on macOS. A missing lock helper stops writes safely.

```sh
loc init                      # New project only. Enter the API URL and API key.
loc status                    # Read-only. Exit 1 indicates a mismatch or error.
loc push --dry-run            # Preview the base-language upload.
loc push                      # Upload changed source strings.
loc pull --stage public --locales en,ja
loc sync                      # Push, then pull using project defaults.
```

Save local edits before pulling or syncing. Pull replaces in-scope files and
removes stale ones. A push never deletes remote keys or publishes drafts.
On both macOS and Linux, pull stops if a selected locale differs from another
project locale only by case (for example, `en` and `EN`). Use a single spelling
in the project settings and config to avoid overwriting a file on macOS.
A partial pull also stops if a locale or manifest would overwrite an unselected
project locale through a symlink. Give each locale its own file before retrying.
Locale filters accept codes such as `en` and `pt-BR`, including retired codes
whose stale files should be removed.

Use `loc <command> --help` for flags. See the shared [config](../cli/README.md#config--x-localeconfigyaml)
and [command reference](../cli/README.md#commands) for flat and modular layouts,
`--full`, draft/public behavior, and mismatch categories. Commander prints
plain-text reports. A usage error exits with code 2.

For CI, set `X_LOCALE_API_KEY` and run `loc init -y -u https://your-server`.
Keys read from the environment stay out of the config. A saved key takes
precedence on later commands. Keep `.x-locale/` out of source control.

The client supports `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`.
Proxy addresses can include a scheme or use `host:port` (HTTP by default).
The two-minute request timeout also covers establishing a proxy tunnel.
For TLS inspection, set `SSL_CERT_FILE` to an approved PEM CA bundle or
`NODE_EXTRA_CA_CERTS` to additional trusted roots before starting Node.
Certificate verification stays enabled. Use `XLOCALE_WEB_URL` for a separate
review site and `X_LOCALE_JOB_TIMEOUT` to change the 1800-second job wait.

### Migrating an existing Python config

Use one plain YAML merge key (`<<: *defaults`) per mapping. To combine defaults,
use a sequence such as `<<: [*project, *shared]`. Explicit settings override
merged defaults. Duplicate keys and unsupported tags such as `!!merge [<<]`
stop the command before it contacts the server.

If `loc status` reports `Invalid project_slug. Expected text.` or a similar
error, check the named field in `.x-locale/config.yaml`. The Node CLI reads
unquoted `y`, `Y`, `n` and `N` as YAML booleans. Quote those values when
they represent text. For example, a project named `y` with output folder
`n` can use these settings in both CLIs.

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

`npm pack` compiles the TypeScript modules and creates `x-locale-cli-0.1.0.tgz`
in `cli-js/`.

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
cd cli
CLI_E2E_RUNTIME=node uv run pytest tests/e2e -m e2e
```

The Node tests use loopback servers, OpenSSL and Python 3 for the lock
interoperability check. The [shared end-to-end suite](../cli/README.md#e2e-tests-ship-gate)
requires the backend and PostgreSQL. It runs the same scenarios against the Node
CLI and checks that Python and Node can alternate in one project. Omit
`CLI_E2E_RUNTIME` to exercise the legacy implementation.
