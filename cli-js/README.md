# loc for Node.js

This TypeScript CLI uses Commander.js and runs on Node.js 18+ on macOS and Linux.
It uses the same `loc` commands, project files and server API as the
[Python CLI](../cli/README.md).
Python, uv, admin access and a build toolchain are unnecessary to run it.

## Install from an offline package

Ask a teammate with npm registry access to run these commands from the repository
root and share the resulting `cli-js/x-locale-cli-0.1.0.tgz` through an approved
channel. One archive works on both platforms. `npm pack` compiles the TypeScript
source into separate JavaScript modules and includes all runtime dependencies.
The destination computer needs only Node.js and npm for installation.

```sh
cd cli-js
npm ci
npm pack
```

On the destination computer, use a separate install directory so your existing
Python or standalone `loc` stays available. Adjust the archive path if needed.

```sh
node --version
npm install --global --prefix "$HOME/.local/loc-node" --offline --ignore-scripts \
  --no-audit --no-fund --no-update-notifier "$HOME/Downloads/x-locale-cli-0.1.0.tgz"
"$HOME/.local/loc-node/bin/loc" --help
```

To use Node's `loc` for this terminal session, put it first on your PATH.

```sh
export PATH="$HOME/.local/loc-node/bin:$PATH"
command -v loc
```

Add the export to `~/.zshrc` or `~/.bashrc` to make the choice permanent.
To switch back, remove the export and start a fresh terminal. You can also
call either executable by its full path.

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
Use `loc <command> --help` for flags. See the shared [config](../cli/README.md#config--x-localeconfigyaml)
and [command reference](../cli/README.md#commands) for flat and modular layouts,
`--full`, draft/public behavior, and mismatch categories. Commander prints
plain-text reports. A usage error exits with code 2.

For CI, set `X_LOCALE_API_KEY` and run `loc init -y -u https://your-server`.
Keys read from the environment stay out of the config. A saved key takes
precedence on later commands. Keep `.x-locale/` out of source control.

The client supports `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY`.
For TLS inspection, set `SSL_CERT_FILE` to an approved PEM CA bundle or
`NODE_EXTRA_CA_CERTS` to additional trusted roots before starting Node.
Certificate verification stays enabled. Use `XLOCALE_WEB_URL` for a separate
review site and `X_LOCALE_JOB_TIMEOUT` to change the 1800-second job wait.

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
