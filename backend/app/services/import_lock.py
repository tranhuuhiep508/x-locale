"""Serialize imports and undo without locking the project row."""

import uuid
from threading import Event

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.engine import Connection
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

IMPORT_LOCK_NAMESPACE = 0x584C494D


def _lock_params(project_id: uuid.UUID) -> dict[str, object]:
    return {"namespace": IMPORT_LOCK_NAMESPACE, "project_uuid": str(project_id)}


def _busy() -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={
            "code": "import_in_progress",
            "message": "An import is already running for this project, try again when it finishes.",
        },
    )


def wait_for_import_lock(
    db: Session, project_id: uuid.UUID, *, abort: Event, timeout_seconds: float
) -> bool:
    """Queue an import worker with a bounded wait, without changing the work's lock timeout."""
    if abort.is_set():
        return False

    configured_timeout_ms = db.scalar(
        text("SELECT setting::integer FROM pg_settings WHERE name = 'lock_timeout'")
    )
    timeout_ms = max(1, int(timeout_seconds * 1000))
    if configured_timeout_ms:
        timeout_ms = min(configured_timeout_ms, timeout_ms)
    set_timeout = text("SELECT set_config('lock_timeout', :timeout, true)")
    db.execute(set_timeout, {"timeout": f"{timeout_ms}ms"})
    if abort.is_set():
        return False

    try:
        db.execute(
            text("SELECT pg_advisory_xact_lock(:namespace, hashtext(:project_uuid))"),
            _lock_params(project_id),
        )
    except OperationalError as exc:
        if getattr(exc.orig, "sqlstate", None) == "55P03":
            raise HTTPException(
                503, "Timed out waiting for the import lock. Please try again."
            ) from exc
        raise

    db.execute(set_timeout, {"timeout": f"{configured_timeout_ms}ms"})
    return True


def acquire_import_lock(db: Session, project_id: uuid.UUID) -> None:
    acquired = db.scalar(
        text("SELECT pg_try_advisory_xact_lock(:namespace, hashtext(:project_uuid))"),
        _lock_params(project_id),
    )
    if not acquired:
        raise _busy()


def acquire_import_session_lock(db: Connection, project_id: uuid.UUID) -> None:
    """Block until this connection holds the session lock.

    The lock survives commit and is released on unlock or when the connection closes.
    """
    db.execute(
        text("SELECT pg_advisory_lock(:namespace, hashtext(:project_uuid))"),
        _lock_params(project_id),
    )


def release_import_session_lock(db: Connection, project_id: uuid.UUID) -> None:
    db.execute(
        text("SELECT pg_advisory_unlock(:namespace, hashtext(:project_uuid))"),
        _lock_params(project_id),
    )


def import_lock_waiting(db: Session | Connection, project_id: uuid.UUID, backend_pid: int) -> bool:
    """Check that this session blocks the expected waiter on this project's import lock."""
    waiting = db.scalar(
        text(
            """
            SELECT EXISTS (
                SELECT 1 FROM pg_locks
                WHERE locktype = 'advisory'
                  AND classid = CAST(:namespace AS oid)
                  AND objid = hashtext(:project_uuid)::oid
                  AND pid = :backend_pid
                  AND NOT granted
                  AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
            )
            """
        ),
        {**_lock_params(project_id), "backend_pid": backend_pid},
    )
    return bool(waiting)
