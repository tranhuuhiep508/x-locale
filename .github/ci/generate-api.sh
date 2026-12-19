#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
schema=$(mktemp --suffix=.json)
trap 'rm -f "$schema"' EXIT
(cd backend && uv run --frozen python -c 'import json; from app.main import app; print(json.dumps(app.openapi()))') > "$schema"
frontend/node_modules/.bin/openapi-typescript "$schema" -o frontend/src/lib/api/openapi.d.ts
