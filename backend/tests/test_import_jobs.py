"""Large imports and undos run as background jobs when the client opts in."""

import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from threading import Event, Thread, current_thread

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import NullPool

from app import database
from app.config import settings
from app.models import Activity, Job, JobStatus, Module, StringEntry
from app.routers import sync as sync_router
from app.services import import_bulk, import_lock, imports, job_progress, jobs
from app.services.jobs import wants_async
from tests.helpers import make_project, source_versions
from tests.test_import_concurrency import (
    BUSY,
    KINDS,
    catalog_state,
    import_request,
    seed_import_project,
)
from tests.test_project_members import _add_user, _as

ASYNC = {"Prefer": "respond-async"}


@pytest.fixture()
def project(client, session_factory):
    return seed_import_project(client, session_factory)


@pytest.fixture()
def small_threshold(monkeypatch):
    monkeypatch.setattr(settings, "import_async_threshold", 1)


def async_request(project, kind, **options):
    path, kwargs = import_request(project, kind, **options)
    kwargs["headers"] = {**kwargs.get("headers", {}), **ASYNC}
    return path, kwargs


def poll(client, project, kind, job_id, *, until_done=True, timeout=10):
    headers = {"X-API-Key": project["api_key"]} if kind == "cli" else {}
    deadline = time.monotonic() + timeout
    while True:
        response = client.get(f"/api/jobs/{job_id}", headers=headers)
        assert response.status_code == 200, response.text
        body = response.json()
        if not until_done or body["status"] in ("completed", "failed"):
            return body
        if time.monotonic() >= deadline:
            return body
        time.sleep(0.02)


@pytest.mark.parametrize(
    "prefer,expected",
    [
        (None, False),
        ("", False),
        ("respond-async", True),
        ("wait=10, respond-async", True),
        ("Respond-Async; foo=bar", True),
        ("return=minimal", False),
    ],
)
def test_prefer_header_parsing(prefer, expected):
    assert wants_async(prefer) is expected


@pytest.mark.parametrize("kind", KINDS)
def test_large_import_returns_202_and_job_completes(
    client, project, session_factory, small_threshold, kind
):
    path, kwargs = async_request(project, kind)
    accepted = client.post(path, **kwargs)
    assert accepted.status_code == 202, accepted.text
    body = accepted.json()
    assert body["status"] == "running"
    assert body["kind"] == ("excel_import" if kind == "xlsx" else "import")
    assert accepted.headers["location"] == f"/api/jobs/{body['job_id']}"

    job = poll(client, project, kind, body["job_id"])
    assert job["status"] == "completed", job
    assert job["error"] is None
    assert job["progress"]["phase"] == "done"
    result = job["result"]
    assert (result["created"], result["updated"], result["dry_run"]) == (1, 1, False)
    with session_factory() as db:
        keys = set(
            db.scalars(
                select(StringEntry.key).where(StringEntry.project_id == uuid.UUID(project["id"]))
            )
        )
        audited = db.scalars(
            select(Activity).where(Activity.batch_id == uuid.UUID(result["batch_id"]))
        ).all()
    assert {"changed", "added", "unrelated"} <= keys
    assert {row.batch_kind.value for row in audited} == {
        "excel_import" if kind == "xlsx" else "cli_push" if kind == "cli" else "import"
    }


def test_import_progress_can_write_while_editor_waits_for_import_lock(
    client, project, session_factory, small_threshold, monkeypatch
):
    with session_factory() as db:
        string_id = db.scalar(
            select(StringEntry.id).where(
                StringEntry.project_id == uuid.UUID(project["id"]), StringEntry.key == "changed"
            )
        )
    assert string_id is not None
    tiny = create_engine(database.engine.url, pool_size=1, max_overflow=0, pool_timeout=1)
    sessions = sessionmaker(bind=tiny, autoflush=False)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(job_progress, "SessionLocal", sessions)
    import_locked, editor_waiting, release_import = Event(), Event(), Event()
    original_progress = import_bulk.report_progress

    def pause_progress(db, phase, *counts):
        if phase == "validating":
            import_locked.set()
            assert release_import.wait(5), "test did not resume the import"
        original_progress(db, phase, *counts)

    monkeypatch.setattr(import_bulk, "report_progress", pause_progress)

    @event.listens_for(tiny, "before_cursor_execute")
    def watch_editor_lock(conn, cursor, statement, parameters, context, executemany):
        if "lock_string_ids" in statement and "FOR UPDATE" in statement:
            editor_waiting.set()

    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            try:
                path, kwargs = async_request(project, "json")
                accepted = client.post(path, **kwargs)
                assert accepted.status_code == 202, accepted.text
                assert import_locked.wait(5), "import did not reach progress reporting"
                patch = pool.submit(
                    client.patch,
                    f"/api/projects/{project['id']}/strings/{string_id}",
                    json={"description": "Edited after import"},
                )
                assert editor_waiting.wait(5), "editor did not try to lock the imported string"
            finally:
                release_import.set()
            edited = patch.result(timeout=5)
            assert edited.status_code == 200, edited.text
        job = poll(client, project, "json", accepted.json()["job_id"])
        assert job["status"] == "completed", job
        assert edited.json()["source_text"] == "Imported"
        assert edited.json()["description"] == "Edited after import"
    finally:
        tiny.dispose()


@pytest.mark.parametrize("kind", KINDS)
def test_async_dry_run_reports_without_writing(
    client, project, session_factory, small_threshold, kind
):
    before = catalog_state(session_factory, project)
    path, kwargs = async_request(project, kind, dry_run=True)
    accepted = client.post(path, **kwargs)
    assert accepted.status_code == 202, accepted.text
    job = poll(client, project, kind, accepted.json()["job_id"])
    assert job["status"] == "completed", job
    assert job["result"]["dry_run"] is True
    assert job["result"]["diff"]["create_count"] == 1
    assert catalog_state(session_factory, project) == before


@pytest.mark.parametrize("kind", ["json", "cli"])
def test_small_or_not_opted_in_imports_stay_sync(client, project, monkeypatch, kind):
    monkeypatch.setattr(settings, "import_async_threshold", 1)
    path, kwargs = import_request(project, kind)
    response = client.post(path, **kwargs)
    assert response.status_code == 200, response.text
    assert response.json()["created"] == 1

    monkeypatch.setattr(settings, "import_async_threshold", 1000)
    project["versions"] = source_versions(client, f"/api/projects/{project['id']}")
    path, kwargs = async_request(
        project, kind, previous={"incoming/changed": "Imported", "incoming/added": "Created"}
    )
    response = client.post(path, **kwargs)
    assert response.status_code == 200, response.text
    assert "job_id" not in response.json()


def test_opted_in_excel_import_always_runs_as_job(client, project, monkeypatch):
    monkeypatch.setattr(settings, "import_async_threshold", 1000)
    path, kwargs = async_request(project, "xlsx")
    response = client.post(path, **kwargs)
    assert response.status_code == 202, response.text
    assert poll(client, project, "xlsx", response.json()["job_id"])["status"] == "completed"
    path, kwargs = import_request(project, "xlsx")
    assert client.post(path, **kwargs).status_code == 200


@pytest.mark.parametrize("kind", ["json", "cli"])
def test_running_job_is_visible_and_holds_import_lock(
    client, project, session_factory, small_threshold, monkeypatch, kind
):
    entered, release = Event(), Event()
    original = jobs.wait_for_import_lock

    def pause(db, project_id, **options):
        acquired = original(db, project_id, **options)
        entered.set()
        assert release.wait(10), "Job test did not release the worker"
        return acquired

    monkeypatch.setattr(jobs, "wait_for_import_lock", pause)
    with ThreadPoolExecutor(max_workers=1) as pool:
        path, kwargs = async_request(project, kind)
        submitting = pool.submit(client.post, path, **kwargs)
        try:
            assert entered.wait(5)
            with session_factory() as db:
                job_id = db.scalar(
                    select(Job.id).where(Job.project_id == uuid.UUID(project["id"]))
                )
            job = poll(client, project, kind, job_id, until_done=False)
            assert job["status"] == "running"
            assert job["progress"]["phase"] == "queued"

            path, kwargs = import_request(project, "cli", ref=project["slug"])
            rejected = client.post(path, **kwargs)
            assert rejected.status_code == 409 and rejected.json() == BUSY
            path, kwargs = async_request(project, "json")
            rejected = client.post(path, **kwargs)
            assert rejected.status_code == 409 and rejected.json() == BUSY
        finally:
            release.set()
        accepted = submitting.result(timeout=10)
    assert accepted.status_code == 202, accepted.text
    assert poll(client, project, kind, job_id)["status"] == "completed"
    with session_factory() as db:
        assert db.scalar(select(Job.status).where(Job.id == job_id)) == JobStatus.completed


@pytest.mark.parametrize("kind", ["json", "cli"])
def test_failed_job_stores_error_and_rolls_back(
    client, project, session_factory, small_threshold, monkeypatch, kind
):
    before = catalog_state(session_factory, project)

    def fail_import(db, project, *_args, **_kwargs):
        db.add(Module(project_id=project.id, slug="rolled-back", name="Rolled back"))
        db.add(StringEntry(project_id=project.id, key="rolled-back", source_text="Temporary"))
        db.flush()
        raise HTTPException(400, "Invalid import")

    path, kwargs = async_request(project, kind)
    with monkeypatch.context() as patch:
        # The worker runs after the response, so the patch must outlive post().
        patch.setattr(
            imports, "import_modular_payload" if kind == "cli" else "import_json_data", fail_import
        )
        accepted = client.post(path, **kwargs)
        assert accepted.status_code == 202, accepted.text
        job = poll(client, project, kind, accepted.json()["job_id"])
    assert job["status"] == "failed"
    assert job["error"] == "Invalid import"
    assert job["result"] == {"error": {"status_code": 400, "detail": "Invalid import"}}
    assert job["completed_at"] is not None
    assert catalog_state(session_factory, project) == before
    path, kwargs = import_request(project, kind)
    assert client.post(path, **kwargs).status_code == 200


def test_failed_job_keeps_structured_detail(client, project, session_factory, small_threshold):
    with session_factory() as db:
        row = db.scalar(select(StringEntry).where(StringEntry.key == "unrelated"))
        string_id = row.id
    deleted = client.delete(f"/api/projects/{project['id']}/strings/{string_id}")
    assert deleted.status_code in (200, 204), deleted.text
    path = f"/api/projects/{project['id']}/strings/import"
    accepted = client.post(
        path,
        json={"strings": {"unrelated": "Back", "fresh": "New"}},
        headers={"X-API-Key": project["api_key"], **ASYNC},
    )
    assert accepted.status_code == 202, accepted.text
    job = poll(client, project, "cli", accepted.json()["job_id"])
    assert job["status"] == "failed"
    error = job["result"]["error"]
    assert error["status_code"] == 409
    assert job["error"]


def test_job_polling_is_scoped_to_the_job_project(client, project, small_threshold):
    path, kwargs = async_request(project, "cli")
    job_id = client.post(path, **kwargs).json()["job_id"]

    other = make_project(client, "Other jobs project")
    other_key = client.post(f"/api/projects/{other['id']}/api-keys", json={"name": "Other"})
    assert other_key.status_code == 201, other_key.text

    own = client.get(f"/api/jobs/{job_id}", headers={"X-API-Key": project["api_key"]})
    assert own.status_code == 200
    foreign = client.get(f"/api/jobs/{job_id}", headers={"X-API-Key": other_key.json()["key"]})
    assert foreign.status_code == 404
    missing = client.get(f"/api/jobs/{uuid.uuid4()}", headers={"X-API-Key": project["api_key"]})
    assert missing.status_code == 404
    invalid = client.get(f"/api/jobs/{job_id}", headers={"X-API-Key": "invalid"})
    assert invalid.status_code == 401

    assert client.get(f"/api/jobs/{job_id}").status_code == 200
    outsider = _add_user("jobs-outsider@example.com")
    client.cookies.clear()
    assert client.get(f"/api/jobs/{job_id}", cookies=_as(outsider)).status_code == 404
    assert poll(client, project, "cli", job_id)["status"] == "completed"


def test_second_import_during_handoff_is_rejected(
    client, project, session_factory, small_threshold, monkeypatch
):
    entered, release = Event(), Event()
    original = import_lock.release_import_session_lock

    def pause(db, project_id):
        entered.set()
        assert release.wait(10), "Handoff test did not release the session lock"
        original(db, project_id)

    monkeypatch.setattr(import_lock, "release_import_session_lock", pause)
    with ThreadPoolExecutor(max_workers=1) as pool:
        path, kwargs = async_request(project, "cli")
        submitting = pool.submit(client.post, path, **kwargs)
        try:
            assert entered.wait(5), "Import did not reach the lock handoff"
            with session_factory() as db:
                source = db.scalar(
                    select(StringEntry.source_text).where(
                        StringEntry.project_id == uuid.UUID(project["id"]),
                        StringEntry.key == "changed",
                    )
                )
            assert source == "Before"
            rejected = client.post(
                f"/api/projects/{project['id']}/strings/import",
                json={"modules": {"incoming": {"vi": {"changed": "Newer", "added": "Newer"}}}},
                headers={"X-API-Key": project["api_key"]},
            )
            assert rejected.status_code == 409 and rejected.json() == BUSY
        finally:
            release.set()
        accepted = submitting.result(timeout=15)
    assert accepted.status_code == 202, accepted.text
    job = poll(client, project, "cli", accepted.json()["job_id"])
    assert job["status"] == "completed", job
    with session_factory() as db:
        source = db.scalar(
            select(StringEntry.source_text).where(
                StringEntry.project_id == uuid.UUID(project["id"]),
                StringEntry.key == "changed",
            )
        )
    assert source == "Imported"


def test_handoff_unlock_failure_invalidates_connection_and_releases_lock(session_factory, monkeypatch):
    project_id = uuid.uuid4()
    queued = Future()
    invalidated = Event()
    lock_connections = []

    def fail_unlock(conn, locked_project_id):
        assert locked_project_id == project_id
        lock_connections.append(conn)
        with session_factory() as observer, pytest.raises(HTTPException) as exc:
            import_lock.acquire_import_lock(observer, project_id)
        assert exc.value.status_code == 409
        original = conn.invalidate

        def track_invalidation():
            original()
            invalidated.set()

        monkeypatch.setattr(conn, "invalidate", track_invalidation)
        raise RuntimeError("Injected handoff unlock failure")

    monkeypatch.setattr(import_lock, "release_import_session_lock", fail_unlock)
    try:
        jobs._hold_session_lock(project_id, Future(), Event(), lambda conn: None, queued)
        assert queued.result(timeout=0) is None and invalidated.is_set()
        assert len(lock_connections) == 1
        assert lock_connections[0].engine is jobs.job_lock_engine
        assert isinstance(lock_connections[0].engine.pool, NullPool)
        assert lock_connections[0].closed
        with session_factory() as observer:
            import_lock.acquire_import_lock(observer, project_id)
    finally:
        # Clear a leaked advisory lock if this test runs against the old handoff.
        database.engine.dispose()


def test_handoff_aborts_when_worker_does_not_queue(
    client, project, small_threshold, monkeypatch, session_factory
):
    original = jobs.wait_for_import_lock
    waiting, release = Event(), Event()
    workers = []
    lock_results = []

    def delay_worker(db, project_id, **options):
        workers.append(current_thread())
        waiting.set()
        assert release.wait(5), "test did not release delayed worker"
        acquired = original(db, project_id, **options)
        lock_results.append(acquired)
        return acquired

    monkeypatch.setattr(jobs, "wait_for_import_lock", delay_worker)
    monkeypatch.setattr(jobs, "_HANDOFF_TIMEOUT_S", 0.5)
    try:
        path, kwargs = async_request(project, "cli")
        response = client.post(path, **kwargs)
        assert waiting.wait(2)
        assert response.status_code == 503, response.text
        with session_factory() as db:
            import_lock.acquire_import_lock(db, uuid.UUID(project["id"]))
            release.set()
            workers[0].join(2)
            assert not workers[0].is_alive(), "rejected worker waited on a newer import"
            assert lock_results == [False]
        # The next import can acquire the handoff after the rejected job released it.
        path, kwargs = import_request(project, "cli")
        assert client.post(path, **kwargs).status_code == 200
    finally:
        release.set()
        for worker in workers:
            worker.join(5)
            assert not worker.is_alive()
    with session_factory() as db:
        job = db.query(Job).filter(Job.project_id == uuid.UUID(project["id"])).one()
        assert job.status == JobStatus.failed


def test_replacement_holder_cannot_authorize_stale_import(
    client, project, small_threshold, monkeypatch, session_factory
):
    worker_ready, resume_worker, newer_locked, finish_newer = (Event() for _ in range(4))
    wait = jobs.wait_for_import_lock
    lock = import_lock.acquire_import_session_lock
    acquire = sync_router.acquire_import_lock
    monkeypatch.setattr(jobs, "_HANDOFF_TIMEOUT_S", 1)

    def lose_lock(conn, project_id):
        lock(conn, project_id)
        # Lose ownership while keeping the session available for polling.
        import_lock.release_import_session_lock(conn, project_id)

    def pause(db, project_id, **options):
        worker_ready.set()
        assert resume_worker.wait(5)
        return wait(db, project_id, **options)

    def competing(db, project_id):
        acquire(db, project_id)
        newer_locked.set()
        assert finish_newer.wait(10)

    monkeypatch.setattr(import_lock, "acquire_import_session_lock", lose_lock)
    monkeypatch.setattr(jobs, "wait_for_import_lock", pause)
    with ThreadPoolExecutor(2) as executor:
        try:
            path, kwargs = async_request(project, "cli")
            first = executor.submit(client.post, path, **kwargs)
            assert worker_ready.wait(5)
            monkeypatch.setattr(sync_router, "acquire_import_lock", competing)
            path, kwargs = import_request(project, "cli")
            kwargs["json"]["modules"]["incoming"]["vi"]["changed"] = "Newer"
            second = executor.submit(client.post, path, **kwargs)
            assert newer_locked.wait(5)
            resume_worker.set()
            response = first.result(timeout=8)
        finally:
            resume_worker.set()
            finish_newer.set()
        assert second.result(timeout=5).status_code == 200

    if response.status_code == 202:
        poll(client, project, "cli", response.json()["job_id"])
    with session_factory() as db:
        source = db.scalar(select(StringEntry.source_text).where(StringEntry.key == "changed"))
        job = db.scalars(select(Job)).one()
        assert (response.status_code, job.status, source) == (503, JobStatus.failed, "Newer")


@pytest.mark.parametrize("fail_poll", [False, True])
def test_post_commit_handoff_with_exhausted_request_pool(
    client, project, small_threshold, monkeypatch, session_factory, fail_poll
):
    tiny = create_engine(database.engine.url, pool_size=1, max_overflow=0, pool_timeout=0.25)
    sessions = sessionmaker(bind=tiny, autoflush=False)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(jobs, "SessionLocal", sessions)
    occupied = []
    original = import_lock.import_lock_waiting
    committed = Event()

    def observe_queue(*args, **kwargs):
        if fail_poll and current_thread().name == "import-lock-handoff":
            assert committed.wait(5)
            raise OperationalError("pg_locks", {}, OSError("connection lost"))
        return original(*args, **kwargs)

    monkeypatch.setattr(import_lock, "import_lock_waiting", observe_queue)

    @event.listens_for(sessions, "after_flush")
    def observe_insert(db, context):
        if any(isinstance(obj, Job) for obj in db.new):
            db.info["job_inserted"] = True

    @event.listens_for(sessions, "after_transaction_end")
    def occupy_returned_connection(db, transaction):
        if transaction.parent is None and db.info.pop("job_inserted", False):
            # Simulate another request taking the only connection as soon as we commit.
            occupied.append(tiny.connect())
            committed.set()

    try:
        path, kwargs = async_request(project, "json")
        response = client.post(path, **kwargs)
        assert occupied
    finally:
        for conn in occupied:
            conn.close()
        tiny.dispose()

    if not fail_poll:
        assert response.status_code == 202, response.text
        assert poll(client, project, "json", response.json()["job_id"])["status"] == "completed"
        return
    assert response.status_code == 503, response.text
    with session_factory() as db:
        job = db.scalars(select(Job)).one()
        assert job.status == JobStatus.failed
        assert job.result["error"]["status_code"] == 503
        source = db.scalar(select(StringEntry.source_text).where(StringEntry.key == "changed"))
        assert source == "Before"


@pytest.mark.parametrize("lose_request_connection", [False, True])
def test_request_lock_poll_failure_is_retryable(
    client, project, small_threshold, monkeypatch, session_factory, lose_request_connection
):
    def fail_poll(db, *args, **kwargs):
        if lose_request_connection:
            # SQLAlchemy will discover the disconnection when rolling back.
            db.connection().connection.driver_connection.close()
        raise OperationalError("pg_locks", {}, OSError("connection lost"))

    monkeypatch.setattr(import_lock, "import_lock_waiting", fail_poll)
    path, kwargs = async_request(project, "cli")
    response = client.post(path, **kwargs)
    assert response.status_code == 503, response.text
    with session_factory() as db:
        assert db.scalar(select(Job.id)) is None
        import_lock.acquire_import_lock(db, uuid.UUID(project["id"]))


def test_abort_releases_worker_before_failure_recording(
    client, project, small_threshold, monkeypatch, session_factory
):
    queued, row_locked = Event(), Event()
    recording, resume_recording = Event(), Event()
    original_poll = import_lock.import_lock_waiting
    original_record = jobs._record_failure
    workers = []
    original_wait = jobs.wait_for_import_lock

    def wait(*args, **kwargs):
        workers.append(current_thread())
        return original_wait(*args, **kwargs)

    def fail_once_queued(db, project_id, pid):
        waiting = original_poll(db, project_id, pid)
        if waiting and current_thread().name == "import-lock-handoff":
            queued.set()
            assert row_locked.wait(5)
            raise OperationalError("pg_locks", {}, OSError("lost lock holder"))
        return waiting

    def observe_record(*args, **kwargs):
        recording.set()
        assert resume_recording.wait(5)
        return original_record(*args, **kwargs)

    monkeypatch.setattr(jobs, "wait_for_import_lock", wait)
    monkeypatch.setattr(import_lock, "import_lock_waiting", fail_once_queued)
    monkeypatch.setattr(jobs, "_record_failure", observe_record)
    path, kwargs = async_request(project, "cli")
    with ThreadPoolExecutor(1) as executor:
        with session_factory() as blocker:
            request = executor.submit(client.post, path, **kwargs)
            assert queued.wait(5)
            assert blocker.scalar(select(Job.id).with_for_update()) is not None
            row_locked.set()
            assert recording.wait(5)
            try:
                # The worker must release its lock independently of the cleanup timeout.
                workers[0].join(3)
                assert not workers[0].is_alive()
                with session_factory() as observer:
                    import_lock.acquire_import_lock(observer, uuid.UUID(project["id"]))
            finally:
                resume_recording.set()
            assert request.result(timeout=5).status_code == 503


@pytest.mark.parametrize("disconnect", [False, True])
def test_worker_handoff_disconnect_is_retryable(
    client, project, small_threshold, monkeypatch, session_factory, disconnect
):
    original = jobs.wait_for_import_lock

    def fail_worker(db, *args, **kwargs):
        if disconnect:
            db.connection().connection.driver_connection.close()
            return original(db, *args, **kwargs)
        raise OperationalError("pg_settings", {}, OSError("worker connection lost"))

    monkeypatch.setattr(jobs, "wait_for_import_lock", fail_worker)
    path, kwargs = async_request(project, "cli")
    response = client.post(path, **kwargs)
    assert response.status_code == 503
    with session_factory() as db:
        job = db.scalars(select(Job)).one()
        assert job.status == JobStatus.failed
        assert job.result["error"]["status_code"] == 503


def test_worker_lock_timeout_is_bounded_and_local_to_handoff(session_factory):
    project_id = uuid.uuid4()
    with session_factory() as worker:
        with session_factory() as holder:
            import_lock.acquire_import_lock(holder, project_id)
            worker.execute(text("SET LOCAL statement_timeout = '1s'"))
            with pytest.raises(HTTPException) as error:
                import_lock.wait_for_import_lock(
                    worker, project_id, abort=Event(), timeout_seconds=0.05
                )
            assert error.value.status_code == 503
            worker.rollback()

        worker.execute(text("SET LOCAL lock_timeout = '2s'"))
        assert import_lock.wait_for_import_lock(
            worker, project_id, abort=Event(), timeout_seconds=0.05
        )
        assert worker.scalar(text("SHOW lock_timeout")) == "2s"


def test_handoff_connection_timeout_rejects_job_without_queuing_late_holder(
    client, project, small_threshold, monkeypatch, session_factory
):
    original = jobs.job_lock_engine.connect
    original_acquire = import_lock.acquire_import_session_lock
    release_connection, lock_attempted = Event(), Event()
    holders = []
    project_id = uuid.UUID(project["id"])

    def slow_connect():
        thread = current_thread()
        if thread.name == "import-lock-handoff":
            holders.append(thread)
            assert release_connection.wait(5), "test did not let the holder connect"
        return original()

    def watch_lock(conn, locked_project_id):
        lock_attempted.set()
        return original_acquire(conn, locked_project_id)

    monkeypatch.setattr(jobs.job_lock_engine, "connect", slow_connect)
    monkeypatch.setattr(import_lock, "acquire_import_session_lock", watch_lock)
    monkeypatch.setattr(jobs, "_HANDOFF_TIMEOUT_S", 0.5)
    try:
        with TestClient(client.app, raise_server_exceptions=False) as observer:
            path, kwargs = async_request(project, "cli")
            response = observer.post(path, **kwargs)
            assert len(holders) == 1
            with session_factory() as db:
                # A new import takes the lock before the rejected request's holder connects.
                import_lock.acquire_import_lock(db, project_id)
                release_connection.set()
                holders[0].join(2)
                assert not holders[0].is_alive(), "rejected holder waited on a newer import"
                assert not lock_attempted.is_set()
            assert response.status_code == 503, response.text
    finally:
        release_connection.set()
        for holder in holders:
            holder.join(5)
    with session_factory() as db:
        assert db.scalar(select(Job.id).where(Job.project_id == project_id)) is None


def test_import_request_cannot_launch_after_shutdown_starts_draining(
    client, project, small_threshold, monkeypatch, session_factory
):
    parsing, release_parse, draining, release_recovery = Event(), Event(), Event(), Event()
    original_parse = sync_router.parse_import_file
    recovery = Thread(target=release_recovery.wait)
    original_join = recovery.join

    def pause_parse(*args):
        parsing.set()
        assert release_parse.wait(5), "test did not resume the import request"
        return original_parse(*args)

    def watch_join(timeout=None):
        draining.set()
        return original_join(timeout)

    monkeypatch.setattr(sync_router, "parse_import_file", pause_parse)
    monkeypatch.setattr(recovery, "join", watch_join)
    recovery.start()
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            try:
                path, kwargs = async_request(project, "json")
                submitting = pool.submit(client.post, path, **kwargs)
                assert parsing.wait(5), "request did not reach import parsing"
                stopped = pool.submit(jobs.drain_jobs, recovery, 5)
                assert draining.wait(5), "drain did not reach the recovery thread"
                release_parse.set()
                response = submitting.result(timeout=5)
            finally:
                release_parse.set()
                release_recovery.set()
            stopped.result(timeout=5)
        if response.status_code == 202:
            poll(client, project, "json", response.json()["job_id"])
        assert response.status_code == 503, response.text
        with session_factory() as db:
            assert db.scalar(
                select(Job.id).where(Job.project_id == uuid.UUID(project["id"]))
            ) is None
    finally:
        release_recovery.set()
        original_join(5)


@pytest.mark.parametrize("after_commit", [False, True])
def test_job_start_failure_releases_handoff_lock(
    client, project, small_threshold, monkeypatch, after_commit
):
    finished = Event()
    original_hold = jobs._hold_session_lock
    original_start = jobs.start_job

    def hold(*args):
        try:
            original_hold(*args)
        finally:
            finished.set()

    def fail_start(*args, **kwargs):
        if after_commit:
            original_start(*args, **kwargs)
        raise HTTPException(503, "Job creation failed")

    monkeypatch.setattr(jobs, "_hold_session_lock", hold)
    monkeypatch.setattr(jobs, "start_job", fail_start)
    path, kwargs = async_request(project, "cli")
    response = client.post(path, **kwargs)
    assert response.status_code == 503, response.text
    assert finished.wait(2), "Failed startup left the handoff thread waiting"
    path, kwargs = import_request(project, "cli")
    response = client.post(path, **kwargs)
    assert response.status_code == 200, response.text


def test_undo_completion_failure_rolls_back(
    client, project, session_factory, small_threshold, monkeypatch
):
    path, kwargs = import_request(project, "cli")
    imported = client.post(path, **kwargs)
    assert imported.status_code == 200, imported.text
    saved = catalog_state(session_factory, project)
    batch = imported.json()["batch_id"]
    original = jobs._finish

    def fail_completion(job, status, *, phase):
        if phase == "done":
            raise RuntimeError("completion failed")
        original(job, status, phase=phase)

    monkeypatch.setattr(jobs, "_finish", fail_completion)
    accepted = client.post(
        f"/api/projects/{project['id']}/activities/batch/{batch}/revert",
        headers=ASYNC,
    )
    assert accepted.status_code == 202, accepted.text
    job = poll(client, project, "session", accepted.json()["job_id"])
    assert job["status"] == "failed", job
    assert job["result"]["error"]["status_code"] == 500
    assert catalog_state(session_factory, project) == saved


def test_large_undo_runs_as_job(client, project, session_factory, monkeypatch):
    before = catalog_state(session_factory, project)["strings"]
    path, kwargs = import_request(project, "cli")
    imported = client.post(path, **kwargs)
    assert imported.status_code == 200, imported.text
    batch = imported.json()["batch_id"]
    undo = f"/api/projects/{project['id']}/activities/batch/{batch}/revert"

    monkeypatch.setattr(settings, "import_async_threshold", 1)
    accepted = client.post(undo, headers=ASYNC)
    assert accepted.status_code == 202, accepted.text
    assert accepted.json()["kind"] == "revert"
    job = poll(client, project, "session", accepted.json()["job_id"])
    assert job["status"] == "completed", job
    assert job["result"]["reverted"] == 2
    after = catalog_state(session_factory, project)["strings"]
    assert {sid: row for sid, row in after.items() if row["deleted_at"] is None} == before


def test_small_undo_stays_sync(client, project, monkeypatch):
    monkeypatch.setattr(settings, "import_async_threshold", 1000)
    path, kwargs = import_request(project, "cli")
    batch = client.post(path, **kwargs).json()["batch_id"]
    undone = client.post(
        f"/api/projects/{project['id']}/activities/batch/{batch}/revert", headers=ASYNC
    )
    assert undone.status_code == 200, undone.text
    assert undone.json()["reverted"] == 2


@pytest.mark.parametrize("change", ["replace", "roundtrip"])
def test_async_checked_push_rejects_same_text_after_review(
    client, project, session_factory, small_threshold, change
):
    path, kwargs = async_request(project, "cli")
    root = f"/api/projects/{project['id']}"
    reviewed = project["versions"]["incoming/changed"]
    url = f"{root}/strings/{reviewed['string_id']}"
    if change == "replace":
        original = client.get(url).json()
        client.patch(url, json={"key": "renamed"}).raise_for_status()
        client.post(
            f"{root}/strings",
            json={"key": "changed", "module_id": original["module_id"], "source_text": "Before"},
        ).raise_for_status()
    else:
        for text in ("Temporary", "Before"):
            client.patch(url, json={"source_text": text}).raise_for_status()
    current = source_versions(client, root)["incoming/changed"]
    assert current != reviewed
    before = catalog_state(session_factory, project)
    accepted = client.post(path, **kwargs)
    assert accepted.status_code == 202, accepted.text
    job = poll(client, project, "cli", accepted.json()["job_id"])
    assert job["status"] == "failed", job
    error = job["result"]["error"]
    assert error["status_code"] == 409
    assert error["detail"]["code"] == "stale_cli_push"
    assert catalog_state(session_factory, project) == before
