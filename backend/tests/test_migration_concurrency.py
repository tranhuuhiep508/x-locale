"""Concurrent startup migrations must serialize via PostgreSQL advisory lock."""

from __future__ import annotations

import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.pool import NullPool

from alembic import command
from tests.postgres_support import BACKEND_DIR, alembic_check, migration_database_url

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
    application_name = "xlocale-alembic-wait-test"
    url = make_url(throwaway_database).update_query_dict({"application_name": application_name})
    env = _cli_env(url.render_as_string(hide_password=False))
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
                                    SELECT 1 FROM pg_stat_activity
                                    WHERE datname = current_database()
                                      AND application_name = :application_name
                                      AND state = 'idle'
                                      AND xact_start IS NULL
                                      AND query LIKE 'SELECT pg_try_advisory_lock%'
                                )
                                """
                            ),
                            {"application_name": application_name},
                        )
                    )
                    if waiting:
                        break
                    time.sleep(0.05)

                assert waiting, "migrate did not wait for the advisory lock outside a transaction"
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


def test_job_indexes_can_build_while_a_legacy_migrator_waits(throwaway_database):
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    with migration_database_url(throwaway_database):
        command.upgrade(config, "v1b49f0a2345")

    engine = create_engine(throwaway_database, poolclass=NullPool)
    application_name = "xlocale-job-index-migrate-test"
    url = make_url(throwaway_database).update_query_dict({"application_name": application_name})
    proc = None

    def wait_like_old_version():
        with engine.begin() as conn:
            conn.execute(text("SET LOCAL statement_timeout = '15s'"))
            conn.execute(
                text("SELECT pg_advisory_lock(hashtext(:lock_key))"), {"lock_key": ALEMBIC_LOCK_KEY}
            )

    def wait_for_query(observer, query):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            assert proc.poll() is None, "migrate exited before the lock wait was observed"
            if observer.scalar(text(query)):
                return
            time.sleep(0.02)
        raise AssertionError("expected a PostgreSQL lock waiter")

    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            with (
                engine.connect() as writer,
                engine.connect().execution_options(isolation_level="AUTOCOMMIT") as observer,
            ):
                writer.execute(text("LOCK TABLE jobs IN ROW EXCLUSIVE MODE"))
                proc = subprocess.Popen(
                    [sys.executable, "-m", "app.cli", "migrate"],
                    cwd=str(BACKEND_DIR),
                    env=_cli_env(url.render_as_string(hide_password=False)),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                )
                wait_for_query(
                    observer,
                    """
                    SELECT EXISTS (
                        SELECT 1 FROM pg_stat_activity
                        WHERE datname = current_database()
                          AND application_name = 'xlocale-job-index-migrate-test'
                          AND query LIKE 'CREATE INDEX%'
                          AND wait_event_type = 'Lock'
                    )
                    """,
                )
                legacy = executor.submit(wait_like_old_version)
                wait_for_query(
                    observer,
                    """
                    SELECT EXISTS (
                        SELECT 1 FROM pg_stat_activity
                        WHERE datname = current_database()
                          AND query LIKE 'SELECT pg_advisory_lock%'
                          AND wait_event = 'advisory'
                          AND backend_xmin IS NOT NULL
                    )
                    """,
                )
                writer.rollback()

            stdout, stderr = proc.communicate(timeout=15)
            assert proc.returncode == 0, (
                f"migrate failed (rc={proc.returncode}):\n{stdout}\n{stderr}"
            )
            legacy.result(timeout=5)
        alembic_check(throwaway_database)
    finally:
        if proc is not None and proc.poll() is None:
            proc.kill()
            proc.wait()
        engine.dispose()
