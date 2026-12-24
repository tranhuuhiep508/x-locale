#!/usr/bin/env bash
# Idempotent, non-interactive cloud environment bootstrap for x-locale.
# Installs uv (Python 3.14), native PostgreSQL 16, backend + CLI deps,
# frontend deps, creates .env, and applies migrations + demo seed.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Allow non-interactive shells that source ~/.bashrc to pick up PATH updates.
sed -i '/case \$- in/,/esac/d' "${HOME}/.bashrc" 2>/dev/null || true

export PATH="/usr/local/bin:${HOME}/.local/bin:${PATH}"
if ! command -v uv >/dev/null 2>&1; then
  echo "Installing uv..."
  curl -LsSf https://astral.sh/uv/install.sh | sh
fi
if [[ -x "${HOME}/.local/bin/uv" ]]; then
  sudo ln -sfn "${HOME}/.local/bin/uv" /usr/local/bin/uv
fi
if [[ -x "${HOME}/.local/bin/uvx" ]]; then
  sudo ln -sfn "${HOME}/.local/bin/uvx" /usr/local/bin/uvx
fi
grep -qxF 'export PATH="/usr/local/bin:${HOME}/.local/bin:${PATH}"' "${HOME}/.bashrc" 2>/dev/null \
  || echo 'export PATH="/usr/local/bin:${HOME}/.local/bin:${PATH}"' >> "${HOME}/.bashrc"
hash -r
uv --version

# Root .env is shared by the backend (Pydantic Settings) and Vite (envDir = repo root).
if [[ ! -f .env ]]; then
  echo "Creating .env from .env.example (AUTH_DEV_BYPASS=true)..."
  cp .env.example .env
  sed -i 's/^AUTH_DEV_BYPASS=false/AUTH_DEV_BYPASS=true/' .env
fi

install_node_deps() {
  local dir="$1"
  if command -v bun >/dev/null 2>&1; then
    local had_bun_lock=0
    if [[ -f "${dir}/bun.lock" || -f "${dir}/bun.lockb" ]]; then
      had_bun_lock=1
    fi
    if (cd "$dir" && bun install --ignore-scripts --no-save); then
      if [[ "$had_bun_lock" -eq 0 ]]; then
        rm -f "${dir}/bun.lock" "${dir}/bun.lockb"
      fi
      return 0
    fi
    if [[ "$had_bun_lock" -eq 0 ]]; then
      rm -f "${dir}/bun.lock" "${dir}/bun.lockb"
    fi
    echo "bun install failed for ${dir}, falling back to npm ci..." >&2
  fi
  npm ci --prefix "$dir" --no-audit --no-fund --prefer-offline --ignore-scripts
}

bg_pids=()
cleanup_bg() {
  for pid in "${bg_pids[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup_bg ERR INT TERM

echo "Installing backend dependencies..."
uv sync --all-extras --project backend &
pid_backend=$!
bg_pids+=("$pid_backend")

echo "Installing Node CLI and frontend dependencies..."
(
  install_node_deps cli-js
  npm run build --prefix cli-js &
  pid_cli_build=$!
  install_node_deps frontend
  wait "$pid_cli_build"
) &
pid_node=$!
bg_pids+=("$pid_node")

# Native PostgreSQL 16 (role xlocale, databases xlocale and xlocale_test).
if ! dpkg -s postgresql-16 >/dev/null 2>&1 || ! command -v pg_isready >/dev/null 2>&1; then
  echo "Installing PostgreSQL 16..."
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends -qq postgresql-16 postgresql-client-16
fi

if ! pg_isready -h 127.0.0.1 -p 5432 -q; then
  pidfile="/var/lib/postgresql/16/main/postmaster.pid"
  if sudo test -f "$pidfile"; then
    pid="$(sudo head -n 1 "$pidfile" || true)"
    if [[ -n "${pid}" ]] && ! sudo kill -0 "$pid" 2>/dev/null; then
      sudo rm -f "$pidfile"
    fi
  fi
  sudo pg_ctlcluster 16 main start
  for _ in $(seq 1 30); do
    if pg_isready -h 127.0.0.1 -p 5432 -q; then
      break
    fi
    sleep 1
  done
  pg_isready -h 127.0.0.1 -p 5432 -q
fi

sudo -u postgres psql -v ON_ERROR_STOP=1 -d postgres <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'xlocale') THEN
    CREATE ROLE xlocale LOGIN PASSWORD 'xlocale' CREATEDB;
  ELSE
    ALTER ROLE xlocale WITH LOGIN PASSWORD 'xlocale' CREATEDB;
  END IF;
END
$$;
SQL

for db in xlocale xlocale_test; do
  if [[ "$(sudo -u postgres psql -d postgres -Atqc "SELECT 1 FROM pg_database WHERE datname = '${db}'")" != "1" ]]; then
    sudo -u postgres createdb -O xlocale -T template0 "$db"
  fi
done
PGPASSWORD=xlocale psql -h 127.0.0.1 -U xlocale -d xlocale -Atqc "SELECT 1" >/dev/null

# Wait for backend venv before running migrations and seeding.
wait "$pid_backend"

# Drop any non-Postgres DATABASE_URL / TEST_DATABASE_URL so repo .env wins.
case "${DATABASE_URL:-}" in
  postgres://* | postgresql://* | postgresql+* | postgres+*) ;;
  *) unset DATABASE_URL ;;
esac
case "${TEST_DATABASE_URL:-}" in
  postgres://* | postgresql://* | postgresql+* | postgres+*) ;;
  *) unset TEST_DATABASE_URL ;;
esac

echo "Applying migrations and seeding Demo App..."
(cd backend && uv run python -m app.cli migrate && uv run python -m app.cli seed-demo)

# Ensure Node CLI build and frontend deps finished.
wait "$pid_node"
trap - ERR INT TERM

echo "Environment setup complete."
