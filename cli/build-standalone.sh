#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Keep build tools and the bundled Python separate from the development environment.
export UV_PROJECT_ENVIRONMENT=build/standalone-venv
uv sync --locked --python 3.14 --group standalone
"$UV_PROJECT_ENVIRONMENT/bin/python" -m PyInstaller \
  --onefile --noconfirm --name loc --specpath build x_locale_cli/__main__.py
"$UV_PROJECT_ENVIRONMENT/bin/python" tests/smoke_standalone.py dist/loc
