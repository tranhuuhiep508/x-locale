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

# Drop any non-Postgres DATABASE_URL / TEST_DATABASE_URL so repo .env wins.
case "${DATABASE_URL:-}" in
  postgres://* | postgresql://* | postgresql+* | postgres+*) ;;
  *) unset DATABASE_URL ;;
esac
case "${TEST_DATABASE_URL:-}" in
  postgres://* | postgresql://* | postgresql+* | postgres+*) ;;
  *) unset TEST_DATABASE_URL ;;
esac

TMP_DIR="$(mktemp -d)"
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do
    if [[ -n "$p" ]] && kill -0 "$p" 2>/dev/null; then
      pkill -P "$p" 2>/dev/null || true
      kill "$p" 2>/dev/null || true
      wait "$p" 2>/dev/null || true
    fi
  done
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

apt_update_for_postgres() {
  # postgresql-16 and its dependencies live in Ubuntu's `main` component.
  # Updating only `main` skips ~45MB of universe/restricted/PPA indexes on a
  # cold container, falling back to a full update if not found.
  if [[ -f /etc/apt/sources.list.d/ubuntu.sources ]]; then
    local tmp_sources="${TMP_DIR}/ubuntu-main.sources"
    awk '
      /^Suites:/ { gsub(/ [^ ]*-backports/, ""); print; next }
      /^Components:/ { print "Components: main"; next }
      { print }
    ' /etc/apt/sources.list.d/ubuntu.sources > "$tmp_sources"
    if sudo apt-get update -qq \
         -o "Dir::Etc::sourcelist=${tmp_sources}" \
         -o Dir::Etc::sourceparts="-" \
         -o Acquire::Languages=none \
         -o APT::Get::List-Cleanup="0" \
       && apt-cache show postgresql-16 >/dev/null 2>&1 \
       && apt-cache show postgresql-client-16 >/dev/null 2>&1; then
      return 0
    fi
  fi
  sudo apt-get update -qq -o Acquire::Languages=none
}

setup_postgres() {
  # Native PostgreSQL 16 (role xlocale, databases xlocale and xlocale_test).
  if ! dpkg -s postgresql-16 >/dev/null 2>&1 || ! command -v pg_isready >/dev/null 2>&1; then
    echo "Installing PostgreSQL 16..."
    apt_update_for_postgres
    sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      postgresql-16 postgresql-client-16
  fi

  if ! pg_isready -h 127.0.0.1 -p 5432 -q; then
    local pidfile="/var/lib/postgresql/16/main/postmaster.pid"
    if sudo test -f "$pidfile"; then
      local pid
      pid="$(sudo head -n 1 "$pidfile" || true)"
      if [[ -n "${pid}" ]] && ! sudo kill -0 "$pid" 2>/dev/null; then
        sudo rm -f "$pidfile"
      fi
    fi
    sudo pg_ctlcluster 16 main start
    for _ in $(seq 1 60); do
      if pg_isready -h 127.0.0.1 -p 5432 -q; then
        break
      fi
      sleep 0.5
    done
    pg_isready -h 127.0.0.1 -p 5432 -q
  fi

  if [[ "$(PGPASSWORD=xlocale psql -h 127.0.0.1 -U xlocale -d xlocale -Atqc "SELECT 1 FROM pg_roles WHERE rolname = 'xlocale' AND rolcreatedb" 2>/dev/null || true)" == "1" ]] \
     && PGPASSWORD=xlocale psql -h 127.0.0.1 -U xlocale -d xlocale_test -Atqc "SELECT 1" >/dev/null 2>&1; then
    return 0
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
}

npm_lock_hash() {
  sha256sum "$1/package-lock.json" | awk '{print $1}'
}

npm_ci_fast() {
  local dir=$1
  shift
  # --no-audit avoids downloading ~63MB of advisory packuments (~80s on cold boot).
  npm ci --prefix "$dir" --no-audit --no-fund --no-update-notifier --prefer-offline "$@"
}

setup_backend() {
  echo "Installing backend dependencies..."
  uv sync --frozen --all-extras --project backend
}

setup_cli() {
  local stamp="cli-js/node_modules/.install-lock.sha256"
  local want need_build=0
  want="$(npm_lock_hash cli-js)"
  if [[ ! -d "cli-js/node_modules" || ! -f "$stamp" ]] || [[ "$(<"$stamp")" != "$want" ]]; then
    echo "Installing Node CLI dependencies..."
    npm_ci_fast cli-js --ignore-scripts
    printf '%s\n' "$want" > "$stamp"
    need_build=1
  fi
  if (( need_build )) || [[ ! -f "cli-js/dist/loc.js" ]] \
     || [[ -n "$(find cli-js/src cli-js/package.json cli-js/tsconfig.json -newer cli-js/dist/loc.js -print -quit 2>/dev/null)" ]]; then
    echo "Building the Node CLI..."
    npm run build --prefix cli-js
  else
    echo "Node CLI already built and up to date."
  fi
}

setup_frontend() {
  local stamp="frontend/node_modules/.install-lock.sha256"
  local want
  want="$(npm_lock_hash frontend)"
  if [[ -d "frontend/node_modules" && -f "$stamp" ]] && [[ "$(<"$stamp")" == "$want" ]]; then
    echo "Frontend dependencies already up to date."
    return 0
  fi
  echo "Installing frontend dependencies..."
  npm_ci_fast frontend --ignore-scripts
  printf '%s\n' "$want" > "$stamp"
}

run_track() {
  local name=$1
  shift
  ( "$@" ) > "${TMP_DIR}/${name}.log" 2>&1 &
  local pid=$!
  PIDS+=("$pid")
  printf -v "PID_${name}" '%s' "$pid"
}

wait_track() {
  local name=$1
  local pid_var="PID_${name}"
  local pid="${!pid_var}"
  local rc=0
  wait "$pid" || rc=$?
  cat "${TMP_DIR}/${name}.log"
  return "$rc"
}

echo "Running PostgreSQL, backend, CLI, and frontend setup in parallel..."
run_track postgres setup_postgres
run_track backend setup_backend
run_track cli setup_cli
run_track frontend setup_frontend

# Migrate and seed as soon as Postgres and the backend venv are ready.
wait_track postgres
wait_track backend

echo "Applying migrations and seeding Demo App..."
(
  cd backend
  .venv/bin/python -c 'from app.cli import app; from app.logging import setup_logging; app(["migrate"], standalone_mode=False); setup_logging(); app(["seed-demo"], standalone_mode=False)'
)

wait_track cli
wait_track frontend

echo "Environment setup complete."
