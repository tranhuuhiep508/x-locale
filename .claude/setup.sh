#!/usr/bin/env bash
# Setup script for the Claude cloud environment (x-locale).
# Paste into the environment's "Setup script" field as:
#   bash /home/user/x-locale/.claude/setup.sh
# or run it by hand. Idempotent. Reuses .agents/install.sh so there is one
# source of truth for installs, Postgres, migrations, and demo seeding.
#
#   .claude/setup.sh            install deps + Postgres, migrate, seed, then
#                               start backend (:8000) and frontend (:5173)
#   .claude/setup.sh --no-start install only (skip starting dev servers)
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Installs uv, root .env (AUTH_DEV_BYPASS=true), native Postgres 16,
# backend + CLI Python deps, frontend deps (npm ci), migrations, and demo seed.
bash .agents/install.sh

if [[ "${1:-}" == "--no-start" ]]; then
  echo "Skipping service start (--no-start)."
  exit 0
fi

# Launch backend (:8000) and frontend (:5173) in tmux if not already listening.
port_listening() {
  (echo >/dev/tcp/127.0.0.1/"$1") >/dev/null 2>&1
}

ensure_tmux() {
  local name=$1 dir=$2 port=$3 cmd=$4
  if tmux has-session -t "$name" 2>/dev/null; then
    if port_listening "$port"; then
      return 0
    fi
    tmux kill-session -t "$name" || true
  fi
  tmux new-session -d -s "$name" -c "$dir" "$cmd"
}

ensure_tmux backend "${REPO_ROOT}/backend" 8000 \
  "bash -lc 'case \"\${DATABASE_URL:-}\" in postgres://*|postgresql://*|postgresql+*|postgres+*) ;; *) unset DATABASE_URL ;; esac; case \"\${TEST_DATABASE_URL:-}\" in postgres://*|postgresql://*|postgresql+*|postgres+*) ;; *) unset TEST_DATABASE_URL ;; esac; uv run uvicorn app.main:app --log-config app/logging.json --host 0.0.0.0 --port 8000 --reload > /tmp/xlocale-backend.log 2>&1'"
ensure_tmux frontend "${REPO_ROOT}/frontend" 5173 \
  "bash -lc 'npm run dev -- --host 0.0.0.0 --port 5173 > /tmp/xlocale-frontend.log 2>&1'"

