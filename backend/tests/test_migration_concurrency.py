"""Concurrent startup migrations must serialize via PostgreSQL advisory lock."""

from __future__ import annotations

import os
import subprocess
import sys
import time

from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

from tests.postgres_support import BACKEND_DIR, alembic_check

ALEMBIC_LOCK_KEY = "x-locale:alembic"


def _cli_env(database_url: str) -> dict[str, str]:
    env = os.environ.copy()
    env["DATABASE_URL"] = database_url
    return env


def test_concurrent_cli_migrate_invocations_succeed(throwaway_database):
    env = _cli_env(throwaway_database)
    procs = [
        subprocess.Popen(
            [sys.executable, "-m", "app.cli", "migrate"],
            cwd=str(BACKEND_DIR),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for _ in range(3)
    ]

    results = []
    try:
        for proc in procs:
            stdout, stderr = proc.communicate(timeout=60)
            results.append((proc.returncode, stdout, stderr))
    finally:
        for proc in procs:
            if proc.poll() is None:
                proc.kill()
                proc.wait()

    for returncode, stdout, stderr in results:
        assert returncode == 0, f"migrate failed (rc={returncode}):\n{stdout}\n{stderr}"

    alembic_check(throwaway_database)


def test_migrate_waits_for_advisory_lock_and_releases_it(throwaway_database):
    engine = create_engine(throwaway_database, poolclass=NullPool)
    env = _cli_env(throwaway_database)
    proc = None
    try:
        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as holder:
            holder.execute(
                text("SELECT pg_advisory_lock(hashtext(:lock_key))"),
                {"lock_key": ALEMBIC_LOCK_KEY},
            )
            try:
                proc = subprocess.Popen(
                    [sys.executable, "-m", "app.cli", "migrate"],
                    cwd=str(BACKEND_DIR),
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )

                deadline = time.monotonic() + 15.0
                waiting = False
                while time.monotonic() < deadline:
                    assert proc.poll() is None, "migrate exited before advisory lock was released"
                    waiting = bool(
                        holder.scalar(
                            text(
                                """
                                SELECT EXISTS (
                                    SELECT 1 FROM pg_locks
                                    WHERE database = (
                                        SELECT oid FROM pg_database
                                        WHERE datname = current_database()
                                    )
                                      AND locktype = 'advisory'
                                      AND NOT granted
                                )
                                """
                            )
                        )
                    )
                    if waiting:
                        break
                    time.sleep(0.05)

                assert waiting, "migrate did not block on the PostgreSQL advisory lock"
            finally:
                holder.execute(
                    text("SELECT pg_advisory_unlock(hashtext(:lock_key))"),
                    {"lock_key": ALEMBIC_LOCK_KEY},
                )

        assert proc is not None
        stdout, stderr = proc.communicate(timeout=60)
        assert proc.returncode == 0, f"migrate failed (rc={proc.returncode}):\n{stdout}\n{stderr}"

        with engine.connect().execution_options(isolation_level="AUTOCOMMIT") as checker:
            acquired = checker.scalar(
                text("SELECT pg_try_advisory_lock(hashtext(:lock_key))"),
                {"lock_key": ALEMBIC_LOCK_KEY},
            )
            assert acquired is True
            checker.execute(
                text("SELECT pg_advisory_unlock(hashtext(:lock_key))"),
                {"lock_key": ALEMBIC_LOCK_KEY},
            )
    finally:
        if proc is not None and proc.poll() is None:
            proc.kill()
            proc.wait()
        engine.dispose()
