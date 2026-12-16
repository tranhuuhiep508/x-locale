"""Background jobs: lookup, start, and run."""

from __future__ import annotations

import logging
import threading
import time
import uuid
from collections.abc import AsyncIterator, Callable
from concurrent.futures import Future
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

from fastapi import Depends, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import and_, delete, func, or_, select, text
from sqlalchemy.engine import Connection
from sqlalchemy.exc import OperationalError, SQLAlchemyError
from sqlalchemy.exc import TimeoutError as PoolTimeout
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.auth import membership_for
from app.config import settings
from app.database import SessionLocal, job_lock_engine
from app.models import ACTIVE_JOB_PREDICATE, TERMINAL_JOB_PREDICATE, Job, JobStatus, Project, User
from app.schemas import JobAcceptedOut
from app.services import import_lock
from app.services.import_lock import wait_for_import_lock
from app.services.job_progress import JOB_ID_KEY
from app.services.key_policy import is_key_policy_error, key_policy_conflict

NOT_FOUND = "Job not found"
RESPOND_ASYNC = "respond-async"
logger = logging.getLogger(__name__)

JobWork = Callable[[Session, Project], dict[str, Any]]


def get_job(db: Session, job_id: uuid.UUID, user: User) -> Job:
    """Return a job only when the caller belongs to its project.

    A missing id and a job in a project the caller does not belong to both
    return 404 so the response does not reveal that the job exists.
    """
    job = db.query(Job).filter(Job.id == job_id).first()
    if job is None or membership_for(db, job.project_id, user.id) is None:
        raise HTTPException(status_code=404, detail=NOT_FOUND)
    return job


def wants_async(prefer: str | None) -> bool:
    """True when the ``Prefer`` header asks for ``respond-async`` (RFC 7240)."""
    if not prefer:
        return False
    return any(
        token.split(";", 1)[0].strip().lower() == RESPOND_ASYNC for token in prefer.split(",")
    )


def runs_async(prefer: str | None, size: int) -> bool:
    return wants_async(prefer) and size > settings.import_async_threshold


_HANDOFF_TIMEOUT_S = 5
_HANDOFF_UNAVAILABLE = "Unable to start job. Please try again."
RECOVERY_INTERVAL_S = 60
_JOB_PRUNE_BATCH_SIZE = 1000
JOB_LOCK_NAMESPACE = 0x584C4A42
RECOVERABLE_KINDS = ("import", "excel_import", "revert")
AI_JOB_KINDS = ("translate", "translate_proposals")
INTERRUPTED_MESSAGE = (
    "This operation was interrupted by a server restart or lost worker. Please run it again."
)
_job_threads: set[threading.Thread] = set()
_ai_job_completions: set[threading.Event] = set()
_job_threads_lock = threading.Lock()
_job_admission_open = True


def _require_open_job_admission() -> None:
    if not _job_admission_open:
        raise HTTPException(503, "Server is shutting down. Please try again.")


async def _ai_job_admission() -> AsyncIterator[Callable[[], None]]:
    completion: threading.Event | None = None

    def admit() -> None:
        nonlocal completion
        with _job_threads_lock:
            _require_open_job_admission()
            completion = threading.Event()
            _ai_job_completions.add(completion)

    try:
        yield admit
    finally:
        if completion is not None:
            # Request scope includes the response's background task and its cleanup.
            with _job_threads_lock:
                completion.set()
                _ai_job_completions.discard(completion)


AiJobAdmission = Annotated[Callable[[], None], Depends(_ai_job_admission, scope="request")]


def try_job_lock(db: Connection | Session, job_id: uuid.UUID, *, session: bool = False) -> bool:
    function = "pg_try_advisory_lock" if session else "pg_try_advisory_xact_lock"
    return bool(
        db.scalar(
            text(f"SELECT {function}(:namespace, hashtext(:job_id))"),
            {"namespace": JOB_LOCK_NAMESPACE, "job_id": str(job_id)},
        )
    )


@contextmanager
def owned_job_connection(job_id: uuid.UUID):
    """Keep ownership across work commits/rollbacks without occupying the request pool."""
    conn = job_lock_engine.connect()
    acquired = False
    try:
        acquired = try_job_lock(conn, job_id, session=True)
        if not acquired:
            raise HTTPException(503, _HANDOFF_UNAVAILABLE)
        conn.commit()  # The ORM must start its own transaction on this pinned connection.
        yield conn
    finally:
        try:
            conn.rollback()
            if acquired and not conn.invalidated:
                conn.execute(
                    text("SELECT pg_advisory_unlock(:namespace, hashtext(:job_id))"),
                    {"namespace": JOB_LOCK_NAMESPACE, "job_id": str(job_id)},
                )
                conn.commit()
        except Exception:
            logger.exception("Could not release ownership of job %s", job_id)
            conn.invalidate()
        finally:
            conn.close()


def start_job(
    db: Session, project_id: uuid.UUID, kind: str, meta: dict[str, Any], *, job_id: uuid.UUID
) -> JobAcceptedOut:
    """Create the job as ``running`` and commit, so the first poll already sees it.

    Committing ends the request's transaction lock. ``launch_job`` holds a
    session lock across that commit until the worker is waiting.
    """
    actor = {
        key: value
        for key, value in (db.info.get("activity") or {}).items()
        if key in {"actor_type", "actor_id", "actor_label"}
    }
    created_by = None
    if actor.get("actor_type") == "user" and actor.get("actor_id"):
        created_by = uuid.UUID(str(actor["actor_id"]))
    job = Job(
        id=job_id,
        project_id=project_id,
        kind=kind,
        status=JobStatus.running,
        created_by=created_by,
        payload={
            **meta,
            "actor": actor,
            "progress": {"phase": "queued", "chunks_done": 0, "chunks_total": 0},
        },
    )
    db.add(job)
    db.commit()
    # The commit releases the request connection and expires ORM attributes.
    return JobAcceptedOut(job_id=job_id, status=JobStatus.running.value, kind=kind)


def _hold_session_lock(
    project_id: uuid.UUID,
    ready: Future[int],
    abort: threading.Event,
    confirm_worker: Callable[[Connection], None],
    queued: Future[None],
) -> None:
    """Hold the session lock on a connection this function keeps open.

    ``Session.commit`` returns the request connection to the pool, so the lock
    cannot live there: a later unlock may check out a different connection.
    """
    if abort.is_set():
        return
    try:
        with job_lock_engine.connect() as conn:
            try:
                if abort.is_set():
                    return
                # Bound the lock wait if the request aborts just as the holder queues.
                conn.execute(
                    text("SELECT set_config('lock_timeout', :timeout, true)"),
                    {"timeout": f"{max(1, int(_HANDOFF_TIMEOUT_S * 1000))}ms"},
                )
                pid = conn.execute(text("SELECT pg_backend_pid()")).scalar_one()
                if abort.is_set():
                    return
                ready.set_result(pid)
                import_lock.acquire_import_session_lock(conn, project_id)
                conn.commit()  # Keep the session lock while ending the transaction.
                if not abort.is_set():
                    confirm_worker(conn)
                    queued.set_result(None)
                import_lock.release_import_session_lock(conn, project_id)
            except Exception:
                conn.invalidate()
                raise
    except Exception as exc:
        if not ready.done():
            ready.set_exception(exc)
        elif not queued.done():
            queued.set_exception(exc)
        logger.exception("Import lock handoff failed for project %s", project_id)


def _wait_for_lock_waiter(
    db: Session | Connection, project_id: uuid.UUID, backend_pid: int, thread: threading.Thread
) -> None:
    deadline = time.monotonic() + _HANDOFF_TIMEOUT_S
    while not import_lock.import_lock_waiting(db, project_id, backend_pid):
        if not thread.is_alive() or time.monotonic() >= deadline:
            raise HTTPException(503, _HANDOFF_UNAVAILABLE)
        time.sleep(0.01)


def _handoff_failure(exc: Exception) -> Exception:
    # Either the worker or the launcher can be first to record the failure.
    if isinstance(exc, (TimeoutError, OperationalError, PoolTimeout)):
        return HTTPException(503, _HANDOFF_UNAVAILABLE)
    return exc


def launch_job(
    db: Session,
    project_id: uuid.UUID,
    kind: str,
    meta: dict[str, Any],
    work: JobWork,
) -> JobAcceptedOut:
    """Commit the job, then keep the project locked until the worker is queued.

    The request already holds the transaction lock. A second connection waits
    for the session lock, the commit hands that lock to it, and it unlocks
    only once the worker is blocked on the same key.
    """
    job_id = uuid.uuid4()
    ready: Future[int] = Future()
    execute, abort = threading.Event(), threading.Event()
    dispatched = threading.Event()
    queued: Future[None] = Future()
    holder_ready: Future[int] = Future()

    def run() -> None:
        try:
            run_job(job_id, project_id, work, ready, execute, abort, dispatched)
        finally:
            with _job_threads_lock:
                _job_threads.discard(threading.current_thread())

    worker = threading.Thread(
        target=run,
        name=f"job-{job_id}",
        daemon=True,
    )

    def confirm_worker(conn: Connection) -> None:
        # Poll from the holder itself. A different import blocking the worker
        # cannot authorize this handoff, even if the session lock was lost.
        execute.set()
        _wait_for_lock_waiter(conn, project_id, worker_pid, worker)

    holder = threading.Thread(
        target=_hold_session_lock,
        args=(project_id, holder_ready, abort, confirm_worker, queued),
        name="import-lock-handoff",
        daemon=True,
    )
    job_write_started = False
    try:
        with _job_threads_lock:
            _require_open_job_admission()
            _job_threads.add(worker)
            try:
                worker.start()
            except Exception:
                _job_threads.discard(worker)
                raise
        worker_pid = ready.result(timeout=_HANDOFF_TIMEOUT_S)
        holder.start()
        holder_pid = holder_ready.result(timeout=_HANDOFF_TIMEOUT_S)
        _wait_for_lock_waiter(db, project_id, holder_pid, holder)
        job_write_started = True
        job = start_job(db, project_id, kind, meta, job_id=job_id)
        queued.result(timeout=_HANDOFF_TIMEOUT_S)
        dispatched.set()
        return job
    except Exception as exc:
        abort.set()
        # The worker may already hold the project lock. Release it before
        # rollback or failure recording can stall on a database operation.
        execute.set()
        dispatched.set()
        try:
            db.rollback()
        except SQLAlchemyError:
            # An outage can also disconnect the request during cleanup.
            logger.exception("Could not roll back request for job %s", job_id)
        failure = _handoff_failure(exc)
        if job_write_started:
            try:
                _record_failure(job_id, failure, handoff=True)
            except Exception:
                logger.exception("Could not record job %s launch failure", job_id)
        if failure is not exc:
            raise failure from exc
        raise
    finally:
        if holder.ident is not None:
            holder.join(_HANDOFF_TIMEOUT_S)


def accepted_response(body: JobAcceptedOut) -> JSONResponse:
    return JSONResponse(
        status_code=202,
        content=body.model_dump(mode="json"),
        headers={"Location": f"/api/jobs/{body.job_id}"},
    )


def _error_details(exc: Exception) -> tuple[str, dict[str, Any]]:
    if isinstance(exc, HTTPException):
        detail = exc.detail
        message = detail.get("message") if isinstance(detail, dict) else None
        return str(message or detail), {"status_code": exc.status_code, "detail": detail}
    return "Job failed unexpectedly", {"status_code": 500, "detail": "Job failed unexpectedly"}


def _finish(job: Job, status: JobStatus, *, phase: str) -> None:
    job.status = status
    job.completed_at = datetime.now(UTC)
    payload = dict(job.payload or {})
    progress = dict(payload.get("progress") or {})
    progress["phase"] = phase
    payload["progress"] = progress
    job.payload = payload
    flag_modified(job, "payload")


def _record_failure(
    job_id: uuid.UUID, exc: Exception, *, conn: Connection | None = None, handoff: bool = False
) -> None:
    message, error = _error_details(exc)
    # A lost worker connection must not send failure cleanup back to the request pool.
    db = SessionLocal(bind=conn if conn is not None else job_lock_engine)
    try:
        if handoff:
            # Recovery can finish this job if its row is still locked.
            db.execute(text("SET LOCAL lock_timeout = '1s'"))
        job = (
            db.query(Job)
            .filter(
                Job.id == job_id,
                Job.status == JobStatus.running,
            )
            .with_for_update()
            .first()
        )
        if job is None:
            return
        _finish(job, JobStatus.failed, phase="failed")
        job.error = message
        job.result = {"error": error}
        db.commit()
    finally:
        db.close()


def run_job(
    job_id: uuid.UUID,
    project_id: uuid.UUID,
    work: JobWork,
    ready: Future[int],
    execute: threading.Event,
    abort: threading.Event,
    dispatched: threading.Event,
) -> None:
    """Run ``work`` in its own session while holding the project's import lock.

    ``work`` must leave its writes uncommitted. Completed status is written in
    that same transaction, so a saved import or undo never reads as running
    and a failure rolls the write back.
    """
    try:
        with owned_job_connection(job_id) as conn:
            backend_pid = conn.execute(text("SELECT pg_backend_pid()")).scalar_one()
            conn.commit()
            ready.set_result(backend_pid)
            execute.wait()
            if abort.is_set():
                return
            with SessionLocal(bind=conn) as db:
                acquired = False
                try:
                    acquired = wait_for_import_lock(
                        db, project_id, abort=abort, timeout_seconds=_HANDOFF_TIMEOUT_S
                    )
                    if not acquired:
                        return
                    # A lost handoff connection can grant this lock before dispatch is confirmed.
                    dispatched.wait()
                    if abort.is_set():
                        return
                    job = db.get(Job, job_id)
                    if job is None or job.status != JobStatus.running:
                        return
                    db.info["activity"] = dict((job.payload or {}).get("actor") or {})
                    db.info[JOB_ID_KEY] = job_id
                    project = db.get(Project, project_id)
                    if project is None:
                        raise HTTPException(status_code=404, detail="Project not found")
                    result = work(db, project)
                    db.refresh(job)
                    if job.status != JobStatus.running:
                        db.rollback()
                        return
                    _finish(job, JobStatus.completed, phase="done")
                    job.result = result
                    db.commit()
                except Exception as exc:
                    db.rollback()
                    if abort.is_set():
                        return
                    if not acquired:
                        exc = _handoff_failure(exc)
                    elif is_key_policy_error(exc):
                        exc = key_policy_conflict()
                    if not isinstance(exc, HTTPException):
                        logger.exception("Job %s failed", job_id)
                    _record_failure(
                        job_id, exc, conn=None if conn.invalidated else conn, handoff=not acquired
                    )
    except Exception as exc:
        if not ready.done():
            ready.set_exception(exc)
        else:
            logger.exception("Job %s executor failed; recovery will finish it", job_id)


def recover_abandoned_jobs() -> int:
    """Age selects candidates; database ownership proves that work cannot still commit."""
    eligible = (
        ACTIVE_JOB_PREDICATE,
        or_(
            and_(Job.kind.in_(RECOVERABLE_KINDS), Job.status == JobStatus.running),
            Job.kind.in_(AI_JOB_KINDS),
        ),
        Job.created_at < func.now() - timedelta(seconds=RECOVERY_INTERVAL_S),
    )
    with SessionLocal() as db:
        candidates = db.query(Job.id, Job.project_id, Job.kind).filter(*eligible).all()
    recovered = 0
    for job_id, project_id, kind in candidates:
        with SessionLocal() as db:
            if not try_job_lock(db, job_id):
                continue
            if kind in RECOVERABLE_KINDS:
                try:
                    import_lock.acquire_import_lock(db, project_id)
                except HTTPException as exc:
                    if exc.status_code == 409:
                        continue
                    raise
            job = (
                db.query(Job)
                .filter(Job.id == job_id, *eligible)
                .with_for_update(
                    skip_locked=True,
                )
                .first()
            )
            if job is None:
                continue
            _finish(job, JobStatus.failed, phase="failed")
            job.error = INTERRUPTED_MESSAGE
            job.result = {
                "error": {
                    "status_code": 503,
                    "detail": {
                        "code": "job_interrupted",
                        "message": INTERRUPTED_MESSAGE,
                    },
                }
            }
            db.commit()
            recovered += 1
            logger.warning(
                "Recovered interrupted job %s kind=%s project=%s age_seconds=%.0f",
                job_id,
                job.kind,
                project_id,
                (datetime.now(UTC) - job.created_at).total_seconds(),
            )
    return recovered


def prune_terminal_jobs() -> int:
    """Prune one batch per sweep. Other workers skip rows already being pruned."""
    days = settings.job_retention_days
    if not days:
        return 0
    expired = (
        select(Job.id)
        .where(TERMINAL_JOB_PREDICATE, Job.completed_at < func.now() - timedelta(days=days))
        .order_by(Job.completed_at)
        .limit(_JOB_PRUNE_BATCH_SIZE)
        .with_for_update(skip_locked=True)
    )
    with SessionLocal.begin() as db:
        result = db.execute(
            delete(Job).where(Job.id.in_(expired)),
            execution_options={"synchronize_session": False},
        )
        return result.rowcount


def recover_jobs_safely() -> None:
    try:
        recover_abandoned_jobs()
    except Exception:
        logger.exception("Job recovery failed; retrying on the next interval")
    try:
        prune_terminal_jobs()
    except Exception:
        logger.exception("Job pruning failed; retrying on the next interval")


def recovery_loop(stop: threading.Event) -> None:
    while not stop.wait(RECOVERY_INTERVAL_S):
        recover_jobs_safely()


def open_job_admission() -> None:
    global _job_admission_open
    with _job_threads_lock:
        _job_admission_open = True


def drain_jobs(recovery: threading.Thread, timeout: int) -> None:
    """Close admission and give accepted jobs and recovery one shared shutdown deadline."""
    global _job_admission_open
    deadline = time.monotonic() + timeout
    with _job_threads_lock:
        _job_admission_open = False
        threads = (*_job_threads, recovery)
        ai_jobs = tuple(_ai_job_completions)
    for thread in threads:
        thread.join(max(0, deadline - time.monotonic()))
    for completion in ai_jobs:
        completion.wait(max(0, deadline - time.monotonic()))
    remaining = sum(thread.is_alive() for thread in threads)
    remaining += sum(not completion.is_set() for completion in ai_jobs)
    if remaining:
        logger.warning(
            "Job shutdown timed out with %s jobs or recovery workers still running", remaining
        )
