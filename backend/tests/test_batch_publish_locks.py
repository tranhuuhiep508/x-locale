"""Regression tests for batch publish filtering, lock ordering, and write retries."""

from __future__ import annotations

import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from fastapi import HTTPException
from sqlalchemy import select, text

from app.auth import SESSION_COOKIE, create_session_token
from app.models import Activity, Project, User
from app.schemas import (
    BatchRequest,
    EditorPreviewRequest,
    EditorUpdateProposal,
    EditorUpdateValues,
    StringCreate,
    StringUpdate,
    TranslationUpdate,
)
from app.services import string_editor as string_editor_service
from app.services import strings as strings_service
from app.services import write_transactions as transactions
from tests.helpers import make_project, preview_publish, publish_strings
from tests.test_write_transactions import database_error


@pytest.fixture()
def session_client(client, session_factory):
    # Avoid the dev bypass updating the same user row in overlapping requests.
    client.get("/api/auth/me")
    with session_factory() as db:
        user = db.scalar(select(User).where(User.oidc_issuer == "x-locale-dev"))
        client.cookies.set(SESSION_COOKIE, create_session_token(user))
    return client


def _create_string(
    client,
    pid: str,
    key: str,
    *,
    source: str = "Lưu",
    translations: dict[str, str] | None = None,
    status: str = "draft",
    module_id: str | None = None,
):
    body: dict = {
        "key": key,
        "source_text": source,
        "status": status,
        "translations": translations if translations is not None else {"en": "Save"},
    }
    if module_id is not None:
        body["module_id"] = module_id
    r = client.post(f"/api/projects/{pid}/strings", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def _wait_for_blocking_pid(session_factory, blocker_pid: int, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    with session_factory() as observer:
        while time.monotonic() < deadline:
            blocked = observer.scalar(
                text(
                    "SELECT EXISTS (SELECT 1 FROM pg_stat_activity "
                    "WHERE :blocker = ANY(pg_blocking_pids(pid)))"
                ),
                {"blocker": blocker_pid},
            )
            if blocked:
                return True
            observer.rollback()
            time.sleep(0.02)
    return False


@pytest.mark.parametrize("selection_mode", ["ids", "filter"])
def test_batch_publish_mixed_selection_skips_unchanged_public_rows(
    client, session_factory, selection_mode
):
    project = make_project(client, "Mixed Batch Publish")
    pid = project["id"]
    root = f"/api/projects/{pid}"

    draft_row = _create_string(client, pid, "draft_key", source="Nháp")
    modified_row = _create_string(client, pid, "modified_key", source="Cũ", status="public")
    pending_del_row = _create_string(client, pid, "pending_del_key", source="Xóa", status="public")
    unchanged_1 = _create_string(client, pid, "unchanged_1", source="Giữ 1", status="public")
    unchanged_2 = _create_string(client, pid, "unchanged_2", source="Giữ 2", status="public")
    tombstone = _create_string(client, pid, "tombstone_key", source="Bỏ")

    assert (
        client.patch(f"{root}/strings/{modified_row['id']}", json={"source_text": "Mới"}).status_code
        == 200
    )
    assert client.delete(f"{root}/strings/{pending_del_row['id']}").status_code == 204
    assert client.delete(f"{root}/strings/{tombstone['id']}").status_code == 204

    unchanged_before = {
        row["id"]: (row["published_at"], row["updated_at"], row["updated_by_label"])
        for row in (
            client.get(f"{root}/strings/{unchanged_1['id']}").json(),
            client.get(f"{root}/strings/{unchanged_2['id']}").json(),
        )
    }
    with session_factory() as db:
        activity_counts_before = {
            sid: db.query(Activity).filter(Activity.string_id == uuid.UUID(sid)).count()
            for sid in unchanged_before
        }

    all_ids = [
        draft_row["id"],
        modified_row["id"],
        pending_del_row["id"],
        unchanged_1["id"],
        unchanged_2["id"],
        tombstone["id"],
    ]
    if selection_mode == "ids":
        preview = preview_publish(client, pid, string_ids=all_ids)
        batch_body = {"action": "publish", "string_ids": all_ids, "fingerprint": preview["fingerprint"]}
    else:
        preview = preview_publish(client, pid, filt={})
        batch_body = {"action": "publish", "filter": {}, "fingerprint": preview["fingerprint"]}

    res = client.post(f"{root}/strings/batch", json=batch_body)
    assert res.status_code == 200, res.text
    assert res.json()["affected"] == 3

    for sid, expected in unchanged_before.items():
        after = client.get(f"{root}/strings/{sid}").json()
        assert (after["published_at"], after["updated_at"], after["updated_by_label"]) == expected
        with session_factory() as db:
            count_after = db.query(Activity).filter(Activity.string_id == uuid.UUID(sid)).count()
            assert count_after == activity_counts_before[sid]

    assert client.get(f"{root}/strings/{draft_row['id']}").json()["status"] == "public"
    mod_after = client.get(f"{root}/strings/{modified_row['id']}").json()
    assert mod_after["status"] == "public"
    assert mod_after["published_source_text"] == "Mới"
    del_after = client.get(f"{root}/strings/{pending_del_row['id']}").json()
    assert del_after["deleted_at"] is not None
    assert del_after["pending_delete"] is False
    tomb_after = client.get(f"{root}/strings/{tombstone['id']}").json()
    assert tomb_after["deleted_at"] is not None


def test_batch_publish_only_unchanged_rows_is_noop_and_releases_lock(client, session_factory):
    project = make_project(client, "Noop Publish")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    row = _create_string(client, pid, "save", status="public")
    before = client.get(f"{root}/strings/{row['id']}").json()
    with session_factory() as db:
        activities_before = (
            db.query(Activity).filter(Activity.string_id == uuid.UUID(row["id"])).count()
        )

    result = publish_strings(client, pid, [row["id"]])
    assert result["affected"] == 0

    after = client.get(f"{root}/strings/{row['id']}").json()
    assert after["published_at"] == before["published_at"]
    assert after["updated_at"] == before["updated_at"]
    with session_factory() as db:
        assert (
            db.query(Activity).filter(Activity.string_id == uuid.UUID(row["id"])).count()
            == activities_before
        )
        db.execute(text("SET LOCAL lock_timeout = '500ms'"))
        strings_service.lock_publication(db, uuid.UUID(pid))


def test_create_string_public_locks_publication_before_project_share(
    session_client, session_factory, monkeypatch
):
    client = session_client
    project = make_project(client, "Create Lock Order", layout="modular")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"

    events: list[str] = []
    real_lock_pub = strings_service.lock_publication

    def spy_lock_pub(db, lock_pid):
        events.append("lock_publication")
        return real_lock_pub(db, lock_pid)

    with session_factory() as db:
        proj_row = db.get(Project, project_id)
        real_refresh = db.refresh

        def spy_refresh(instance, *args, **kwargs):
            if instance is proj_row and kwargs.get("with_for_update") == {"read": True}:
                events.append("project_for_share")
            return real_refresh(instance, *args, **kwargs)

        monkeypatch.setattr(strings_service, "lock_publication", spy_lock_pub)
        monkeypatch.setattr(db, "refresh", spy_refresh)
        strings_service.create_string(
            db,
            proj_row,
            StringCreate(key="order_check", source_text="Lưu", status="public"),
        )
    assert events[:2] == ["lock_publication", "project_for_share"]

    # 3-way concurrency: save_editor holds lock_publication before project FOR SHARE,
    # while POST /strings (public) and PATCH /projects/{id} run concurrently.
    monkeypatch.undo()
    draft = _create_string(client, pid, "editor_target", status="draft")
    with session_factory() as db:
        proj_row = db.get(Project, project_id)
        rev = string_editor_service.preview_editor(
            db,
            proj_row,
            EditorPreviewRequest(
                proposal=EditorUpdateProposal(
                    mode="update",
                    string_id=uuid.UUID(draft["id"]),
                    values=EditorUpdateValues(source_text="Updated", expected={"source_text": "Lưu"}),
                )
            ).proposal,
        )

    editor_holding = Event()
    release_editor = Event()
    editor_pids: list[int] = []

    def pause_editor_after_pub_lock(db, lock_pid):
        real_lock_pub(db, lock_pid)
        if not editor_holding.is_set():
            editor_pids.append(db.scalar(text("SELECT pg_backend_pid()")))
            editor_holding.set()
            assert release_editor.wait(5)

    monkeypatch.setattr(strings_service, "lock_publication", pause_editor_after_pub_lock)
    with ThreadPoolExecutor(max_workers=3) as pool:
        editor_fut = pool.submit(
            client.post,
            f"{root}/strings/editor-save",
            json={
                "action": "publish",
                "fingerprint": rev.fingerprint,
                "proposal": {
                    "mode": "update",
                    "string_id": draft["id"],
                    "values": {"source_text": "Updated", "expected": {"source_text": "Lưu"}},
                },
            },
        )
        try:
            assert editor_holding.wait(5)
            create_fut = pool.submit(
                client.post,
                f"{root}/strings",
                json={"key": "concurrent_pub", "source_text": "Lưu", "status": "public"},
            )
            patch_fut = pool.submit(client.patch, root, json={"name": "Renamed Under Contention"})
            assert _wait_for_blocking_pid(session_factory, editor_pids[0])
        finally:
            release_editor.set()
        assert editor_fut.result(timeout=10).status_code == 200
        assert create_fut.result(timeout=10).status_code == 201
        assert patch_fut.result(timeout=10).status_code == 200


def test_create_string_retries_on_deadlock(client, session_factory, monkeypatch):
    monkeypatch.setattr(transactions.time, "sleep", lambda _s: None)
    project = make_project(client, "Create Deadlock Retry")
    project_id = uuid.UUID(project["id"])

    with session_factory() as db:
        real_commit = db.commit
        calls = 0

        def fail_once():
            nonlocal calls
            calls += 1
            if calls == 1:
                raise database_error("40P01")
            real_commit()

        monkeypatch.setattr(db, "commit", fail_once)
        proj = db.get(Project, project_id)
        created = strings_service.create_string(
            db, proj, StringCreate(key="retry_key", source_text="Lưu")
        )
        assert created.key == "retry_key"
        assert calls == 2

    with session_factory() as db:
        monkeypatch.setattr(db, "commit", lambda: (_ for _ in ()).throw(database_error("40P01")))
        proj = db.get(Project, project_id)
        with pytest.raises(HTTPException) as exc:
            strings_service.create_string(
                db, proj, StringCreate(key="exhausted_key", source_text="Lưu")
            )
        assert exc.value.status_code == 409
        assert exc.value.detail["code"] == "concurrent_modification"
        assert exc.value.detail["retryable"] is True


def test_create_string_retry_preserves_base_language_check(client, session_factory, monkeypatch):
    monkeypatch.setattr(transactions.time, "sleep", lambda _s: None)
    empty_project = make_project(client, "Base Change Retry")
    empty_pid = uuid.UUID(empty_project["id"])
    with session_factory() as db:
        proj = db.get(Project, empty_pid)
        real_commit = db.commit
        real_rollback = db.rollback
        calls = 0

        def deadlock_once():
            nonlocal calls
            calls += 1
            if calls == 1:
                raise database_error("40P01")
            real_commit()

        def mutate_base_after_rollback():
            real_rollback()
            if calls == 1:
                with session_factory() as other:
                    other.get(Project, empty_pid).base_language = "en"
                    other.commit()

        monkeypatch.setattr(db, "commit", deadlock_once)
        monkeypatch.setattr(db, "rollback", mutate_base_after_rollback)
        with pytest.raises(HTTPException) as exc:
            strings_service.create_string(
                db, proj, StringCreate(key="k1", source_text="Lưu")
            )
        assert exc.value.status_code == 409
        assert exc.value.detail["code"] == "base_language_changed"


def test_delete_string_locks_row_before_snapshot_on_concurrent_edit(
    session_client, session_factory, monkeypatch
):
    client = session_client
    project = make_project(client, "Delete Snapshot Lock")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"
    s1 = _create_string(client, pid, "k1", source="Một", translations={"en": "Save"})

    editor_locked = Event()
    release_editor = Event()
    blocker_pids: list[int] = []
    real_apply = strings_service.apply_translation_values

    def pause_after_editor_lock(db, entry, translations, scores=None):
        if entry.key == "k1" and not editor_locked.is_set():
            blocker_pids.append(db.scalar(text("SELECT pg_backend_pid()")))
            editor_locked.set()
            assert release_editor.wait(5)
        return real_apply(db, entry, translations, scores)

    monkeypatch.setattr(strings_service, "apply_translation_values", pause_after_editor_lock)
    with ThreadPoolExecutor(max_workers=2) as pool:
        editor_fut = pool.submit(
            client.put,
            f"{root}/strings/{s1['id']}/translations/en",
            json={"value": "One"},
        )
        try:
            assert editor_locked.wait(5)
            delete_fut = pool.submit(client.delete, f"{root}/strings/{s1['id']}")
            assert _wait_for_blocking_pid(session_factory, blocker_pids[0])
        finally:
            release_editor.set()
        assert editor_fut.result(timeout=10).status_code == 200
        assert delete_fut.result(timeout=10).status_code == 204

    with session_factory() as db:
        delete_activity = (
            db.query(Activity)
            .filter(
                Activity.project_id == project_id,
                Activity.string_id == uuid.UUID(s1["id"]),
                Activity.event_type == "string.deleted",
            )
            .one()
        )
        assert delete_activity.after["translations"]["en"] == "One"


def test_delete_string_retries_on_deadlock(client, session_factory, monkeypatch):
    monkeypatch.setattr(transactions.time, "sleep", lambda _s: None)
    project = make_project(client, "Delete Deadlock Retry")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    s1 = _create_string(client, pid, "del_retry", source="Lưu")
    sid = uuid.UUID(s1["id"])

    with session_factory() as db:
        real_commit = db.commit
        calls = 0

        def fail_once():
            nonlocal calls
            calls += 1
            if calls == 1:
                raise database_error("40P01")
            real_commit()

        monkeypatch.setattr(db, "commit", fail_once)
        proj = db.get(Project, project_id)
        strings_service.delete_string(db, proj, sid)
        assert calls == 2

    s2 = _create_string(client, pid, "del_exhausted", source="Lưu")
    sid2 = uuid.UUID(s2["id"])
    with session_factory() as db:
        monkeypatch.setattr(db, "commit", lambda: (_ for _ in ()).throw(database_error("40P01")))
        proj = db.get(Project, project_id)
        with pytest.raises(HTTPException) as exc:
            strings_service.delete_string(db, proj, sid2)
        assert exc.value.status_code == 409
        assert exc.value.detail["code"] == "concurrent_modification"
        assert exc.value.detail["retryable"] is True


@pytest.mark.parametrize("first_winner", ["discard_delete", "publish"])
def test_concurrent_discard_delete_and_batch_publish_never_tombstone_cancelled_delete(
    session_client, session_factory, monkeypatch, first_winner
):
    client = session_client
    project = make_project(client, f"Discard vs Publish {first_winner}")
    pid = project["id"]
    root = f"/api/projects/{pid}"

    created = _create_string(client, pid, "save", status="public")
    sid = created["id"]
    assert client.delete(f"{root}/strings/{sid}").status_code == 204
    fingerprint = preview_publish(client, pid, string_ids=[sid])["fingerprint"]

    real_lock_pub = strings_service.lock_publication
    holding = Event()
    release = Event()
    blocker_pids: list[int] = []

    def gated_lock_pub(db, lock_pid):
        real_lock_pub(db, lock_pid)
        if not holding.is_set():
            blocker_pids.append(db.scalar(text("SELECT pg_backend_pid()")))
            holding.set()
            assert release.wait(5)

    monkeypatch.setattr(strings_service, "lock_publication", gated_lock_pub)

    def run_discard():
        return client.post(
            f"{root}/strings/batch", json={"action": "discard_delete", "string_ids": [sid]}
        )

    def run_publish():
        return client.post(
            f"{root}/strings/batch",
            json={"action": "publish", "string_ids": [sid], "fingerprint": fingerprint},
        )

    with ThreadPoolExecutor(max_workers=2) as pool:
        first_fn, second_fn = (
            (run_discard, run_publish)
            if first_winner == "discard_delete"
            else (run_publish, run_discard)
        )
        first_fut = pool.submit(first_fn)
        try:
            assert holding.wait(5)
            second_fut = pool.submit(second_fn)
            assert _wait_for_blocking_pid(session_factory, blocker_pids[0])
        finally:
            release.set()
        first_res = first_fut.result(timeout=10)
        second_res = second_fut.result(timeout=10)

    row = client.get(f"{root}/strings/{sid}").json()
    if first_winner == "discard_delete":
        assert first_res.status_code == 200, first_res.text
        assert first_res.json()["affected"] == 1
        assert second_res.status_code == 409, second_res.text
        assert second_res.json()["detail"]["code"] == "publish_fingerprint_mismatch"
        assert row["deleted_at"] is None
        assert row["pending_delete"] is False
    else:
        assert first_res.status_code == 200, first_res.text
        assert first_res.json()["affected"] == 1
        assert second_res.status_code == 200, second_res.text
        assert second_res.json()["affected"] == 0
        assert row["deleted_at"] is not None
        assert row["pending_delete"] is False


@pytest.mark.parametrize("action", ["unpublish", "discard_delete", "discard_changes", "restore"])
def test_batch_publication_actions_wait_for_publication_lock(
    session_client, session_factory, action
):
    client = session_client
    project = make_project(client, f"Batch Pub Lock {action}")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"

    if action == "restore":
        row = _create_string(client, pid, "k1", status="draft")
        assert client.delete(f"{root}/strings/{row['id']}").status_code == 204
    else:
        row = _create_string(client, pid, "k1", status="public")
        if action == "discard_delete":
            assert client.delete(f"{root}/strings/{row['id']}").status_code == 204
        elif action == "discard_changes":
            assert (
                client.patch(f"{root}/strings/{row['id']}", json={"source_text": "Edited"}).status_code
                == 200
            )

    with session_factory() as locker, ThreadPoolExecutor(max_workers=1) as pool:
        strings_service.lock_publication(locker, project_id)
        blocker_pid = locker.scalar(text("SELECT pg_backend_pid()"))
        batch_fut = pool.submit(
            client.post,
            f"{root}/strings/batch",
            json={"action": action, "string_ids": [row["id"]]},
        )
        try:
            blocked = _wait_for_blocking_pid(session_factory, blocker_pid, timeout=1.5)
        finally:
            locker.rollback()
        res = batch_fut.result(timeout=10)
        assert res.status_code == 200, res.text
        assert res.json()["affected"] == 1
        assert blocked, f"batch({action}) did not wait on lock_publication"


def test_batch_publish_refreshes_project_layout_under_lock_before_guard(
    session_client, monkeypatch
):
    client = session_client
    project = make_project(client, "Layout Refresh", layout="modular")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    assert client.patch(root, json={"allow_duplicate_keys": True}).status_code == 200
    auth_mod = client.post(f"{root}/modules", json={"slug": "auth", "name": "auth"}).json()["id"]
    home_mod = client.post(f"{root}/modules", json={"slug": "home", "name": "home"}).json()["id"]

    _create_string(client, pid, "save", module_id=auth_mod, status="public")
    home_save = _create_string(client, pid, "save", module_id=home_mod, status="draft")
    fingerprint = preview_publish(client, pid, string_ids=[home_save["id"]])["fingerprint"]

    entered, release = Event(), Event()
    real_lock_pub = strings_service.lock_publication

    def pause_before_lock(db, lock_pid):
        entered.set()
        assert release.wait(5)
        real_lock_pub(db, lock_pid)

    monkeypatch.setattr(strings_service, "lock_publication", pause_before_lock)
    with ThreadPoolExecutor(max_workers=1) as pool:
        publishing = pool.submit(
            client.post,
            f"{root}/strings/batch",
            json={"action": "publish", "string_ids": [home_save["id"]], "fingerprint": fingerprint},
        )
        try:
            assert entered.wait(5)
            changed = client.patch(root, json={"layout": "flat"})
            assert changed.status_code == 200, changed.text
        finally:
            release.set()
        res = publishing.result(timeout=10)

    assert res.status_code == 409, res.text
    assert res.json()["detail"]["code"] == "published_key_conflict"
    assert client.get(f"{root}/strings/{home_save['id']}").json()["status"] == "draft"


def test_concurrent_batch_and_editor_writes_preserve_snapshots_without_deadlock(
    session_client, session_factory, monkeypatch
):
    client = session_client
    project = make_project(client, "Batch vs Editor Snapshots")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"
    mod = client.post(f"{root}/modules", json={"slug": "auth", "name": "auth"}).json()

    s1 = _create_string(client, pid, "k1", source="Một")
    s2 = _create_string(client, pid, "k2", source="Hai")

    editor_locked = Event()
    release_editor = Event()
    blocker_pids: list[int] = []
    real_apply = strings_service.apply_translation_values

    def pause_after_editor_lock(db, entry, translations, scores=None):
        if entry.key == "k1" and not editor_locked.is_set():
            blocker_pids.append(db.scalar(text("SELECT pg_backend_pid()")))
            editor_locked.set()
            assert release_editor.wait(5)
        return real_apply(db, entry, translations, scores)

    monkeypatch.setattr(strings_service, "apply_translation_values", pause_after_editor_lock)
    with ThreadPoolExecutor(max_workers=2) as pool:
        editor_fut = pool.submit(
            client.put,
            f"{root}/strings/{s1['id']}/translations/en",
            json={"value": "One"},
        )
        try:
            assert editor_locked.wait(5)
            batch_fut = pool.submit(
                client.post,
                f"{root}/strings/batch",
                json={
                    "action": "move_module",
                    "string_ids": [s1["id"], s2["id"]],
                    "payload": {"module_id": mod["id"]},
                },
            )
            assert _wait_for_blocking_pid(session_factory, blocker_pids[0])
        finally:
            release_editor.set()
        assert editor_fut.result(timeout=10).status_code == 200
        batch_res = batch_fut.result(timeout=10)
        assert batch_res.status_code == 200
        batch_id = uuid.UUID(batch_res.json()["batch_id"])

    with session_factory() as db:
        move_activity = (
            db.query(Activity)
            .filter(
                Activity.project_id == project_id,
                Activity.string_id == uuid.UUID(s1["id"]),
                Activity.batch_id == batch_id,
            )
            .one()
        )
        assert move_activity.after["translations"]["en"] == "One"
        assert move_activity.after["module_id"] == mod["id"]


def test_apply_batch_retries_on_deadlock(client, session_factory, monkeypatch):
    monkeypatch.setattr(transactions.time, "sleep", lambda _s: None)
    project = make_project(client, "Batch Deadlock Retries")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"
    mod = client.post(f"{root}/modules", json={"slug": "auth", "name": "auth"}).json()
    created = _create_string(client, pid, "retry_key", source="Lưu")
    sid = uuid.UUID(created["id"])

    def run_with_once_deadlock(fn):
        with session_factory() as db:
            real_commit = db.commit
            calls = 0

            def fail_once():
                nonlocal calls
                calls += 1
                if calls == 1:
                    raise database_error("40P01")
                real_commit()

            monkeypatch.setattr(db, "commit", fail_once)
            proj = db.get(Project, project_id)
            result = fn(db, proj)
            assert calls == 2
            return result

    with session_factory() as db:
        entries = strings_service.load_string_entries(db, project_id, [sid])
        fp = strings_service.compute_publish_fingerprint(entries)

    assert (
        run_with_once_deadlock(
            lambda db, proj: strings_service.apply_batch(
                db, proj, BatchRequest(action="publish", string_ids=[sid], fingerprint=fp)
            )
        ).affected
        == 1
    )
    assert (
        run_with_once_deadlock(
            lambda db, proj: strings_service.apply_batch(
                db, proj, BatchRequest(action="unpublish", string_ids=[sid])
            )
        ).affected
        == 1
    )

    # Only currently public rows can queue a removal for discard_delete.
    publish_strings(client, pid, [str(sid)])
    assert client.delete(f"{root}/strings/{sid}").status_code == 204
    assert (
        run_with_once_deadlock(
            lambda db, proj: strings_service.apply_batch(
                db, proj, BatchRequest(action="discard_delete", string_ids=[sid])
            )
        ).affected
        == 1
    )
    assert (
        run_with_once_deadlock(
            lambda db, proj: strings_service.apply_batch(
                db,
                proj,
                BatchRequest(
                    action="move_module",
                    string_ids=[sid],
                    payload={"module_id": mod["id"]},
                ),
            )
        ).affected
        == 1
    )

    with session_factory() as db:
        monkeypatch.setattr(db, "commit", lambda: (_ for _ in ()).throw(database_error("40P01")))
        proj = db.get(Project, project_id)
        with pytest.raises(HTTPException) as exc:
            strings_service.apply_batch(
                db, proj, BatchRequest(action="unpublish", string_ids=[sid])
            )
        assert exc.value.status_code == 409
        assert exc.value.detail["code"] == "concurrent_modification"
        assert exc.value.detail["retryable"] is True


def test_update_string_publish_refreshes_project_layout_under_lock_before_guard(
    session_client, monkeypatch
):
    client = session_client
    project = make_project(client, "Update Layout Refresh", layout="modular")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    assert client.patch(root, json={"allow_duplicate_keys": True}).status_code == 200
    auth_mod = client.post(f"{root}/modules", json={"slug": "auth", "name": "auth"}).json()["id"]
    home_mod = client.post(f"{root}/modules", json={"slug": "home", "name": "home"}).json()["id"]

    _create_string(client, pid, "save", module_id=auth_mod, status="public")
    home_save = _create_string(client, pid, "save", module_id=home_mod, status="draft")

    entered, release = Event(), Event()
    real_lock_pub = strings_service.lock_publication

    def pause_before_lock(db, lock_pid):
        entered.set()
        assert release.wait(5)
        real_lock_pub(db, lock_pid)

    monkeypatch.setattr(strings_service, "lock_publication", pause_before_lock)
    with ThreadPoolExecutor(max_workers=1) as pool:
        updating = pool.submit(
            client.patch,
            f"{root}/strings/{home_save['id']}",
            json={"status": "public"},
        )
        try:
            assert entered.wait(5)
            changed = client.patch(root, json={"layout": "flat"})
            assert changed.status_code == 200, changed.text
        finally:
            release.set()
        res = updating.result(timeout=10)

    assert res.status_code == 409, res.text
    assert res.json()["detail"]["code"] == "published_key_conflict"
    assert client.get(f"{root}/strings/{home_save['id']}").json()["status"] == "draft"


def test_update_string_unpublish_waits_for_publication_lock(session_client, session_factory):
    client = session_client
    project = make_project(client, "Update Unpublish Lock")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"
    row = _create_string(client, pid, "save", status="public")

    with session_factory() as locker, ThreadPoolExecutor(max_workers=1) as pool:
        strings_service.lock_publication(locker, project_id)
        blocker_pid = locker.scalar(text("SELECT pg_backend_pid()"))
        update_fut = pool.submit(
            client.patch,
            f"{root}/strings/{row['id']}",
            json={"status": "draft"},
        )
        try:
            blocked = _wait_for_blocking_pid(session_factory, blocker_pid, timeout=1.5)
        finally:
            locker.rollback()
        res = update_fut.result(timeout=10)
        assert res.status_code == 200, res.text
        assert res.json()["status"] == "draft"
        assert blocked, "PATCH /strings/{id} status=draft did not wait on lock_publication"


@pytest.mark.parametrize("operation", ["delete_string", "update_string", "upsert_translation"])
def test_single_string_writes_lock_project_share_before_lock_strings(
    client, session_factory, monkeypatch, operation
):
    project = make_project(client, f"Single Write Lock Order {operation}")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    row = _create_string(client, pid, "k1", source="Lưu")
    sid = uuid.UUID(row["id"])

    events: list[str] = []
    real_lock_pub = strings_service.lock_publication
    real_lock_strings = strings_service.lock_strings

    def spy_lock_pub(db, lock_pid):
        events.append("lock_publication")
        return real_lock_pub(db, lock_pid)

    def spy_lock_strings(db, lock_pid, ids):
        events.append("lock_strings")
        return real_lock_strings(db, lock_pid, ids)

    with session_factory() as db:
        proj_row = db.get(Project, project_id)
        real_refresh = db.refresh

        def spy_refresh(instance, *args, **kwargs):
            if instance is proj_row and kwargs.get("with_for_update") == {"read": True}:
                events.append("project_for_share")
            return real_refresh(instance, *args, **kwargs)

        monkeypatch.setattr(strings_service, "lock_publication", spy_lock_pub)
        monkeypatch.setattr(strings_service, "lock_strings", spy_lock_strings)
        monkeypatch.setattr(db, "refresh", spy_refresh)

        if operation == "delete_string":
            strings_service.delete_string(db, proj_row, sid)
            assert events == ["lock_publication", "project_for_share", "lock_strings"]
        elif operation == "update_string":
            strings_service.update_string(db, proj_row, sid, StringUpdate(source_text="Mới"))
            assert events == ["project_for_share", "lock_strings"]
        else:
            strings_service.upsert_translation(
                db, proj_row, sid, "en", TranslationUpdate(value="New")
            )
            assert events == ["project_for_share", "lock_strings"]


@pytest.mark.parametrize("operation", ["delete_string", "update_string", "upsert_translation"])
def test_single_string_writes_wait_for_project_update_before_locking_strings(
    session_client, session_factory, operation
):
    client = session_client
    project = make_project(client, f"Single Write Wait Project {operation}")
    pid = project["id"]
    project_id = uuid.UUID(pid)
    root = f"/api/projects/{pid}"
    row = _create_string(client, pid, "k1", source="Lưu")

    with session_factory() as locker, ThreadPoolExecutor(max_workers=1) as pool:
        locker.query(Project).filter(Project.id == project_id).with_for_update().one()
        blocker_pid = locker.scalar(text("SELECT pg_backend_pid()"))

        if operation == "delete_string":
            fut = pool.submit(client.delete, f"{root}/strings/{row['id']}")
        elif operation == "update_string":
            fut = pool.submit(
                client.patch, f"{root}/strings/{row['id']}", json={"source_text": "Mới"}
            )
        else:
            fut = pool.submit(
                client.put,
                f"{root}/strings/{row['id']}/translations/en",
                json={"value": "New"},
            )

        try:
            blocked = _wait_for_blocking_pid(session_factory, blocker_pid, timeout=1.5)
        finally:
            locker.rollback()

        res = fut.result(timeout=10)
        assert res.status_code in (200, 204), res.text
        assert blocked, f"{operation} did not wait on Project FOR UPDATE before locking strings"
