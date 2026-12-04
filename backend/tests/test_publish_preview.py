"""Publish preview loads the same snapshot fields batch publish would apply."""

from __future__ import annotations


def _project(client, name="Preview App"):
    r = client.post(
        "/api/projects",
        json={"name": name, "base_language": "vi", "target_languages": ["en", "ja"]},
    )
    assert r.status_code == 201, r.text
    return r.json()


def _create_string(client, pid, key="save", source="Lưu", translations=None, status="draft"):
    payload = {
        "key": key,
        "source_text": source,
        "status": status,
        "translations": translations or {},
    }
    r = client.post(f"/api/projects/{pid}/strings", json=payload)
    assert r.status_code == 201, r.text
    return r.json()


def test_publish_preview_does_not_mutate(client):
    project = _project(client)
    pid = project["id"]
    created = _create_string(client, pid, translations={"en": "Save"})
    sid = created["id"]

    r = client.post(
        f"/api/projects/{pid}/strings/publish-preview",
        json={"string_ids": [sid]},
    )
    assert r.status_code == 200, r.text
    items = r.json()["items"]
    assert len(items) == 1
    assert items[0]["id"] == sid
    assert items[0]["status"] == "draft"
    assert items[0]["published_key"] is None
    assert isinstance(r.json()["fingerprint"], str)
    assert len(r.json()["fingerprint"]) == 64

    refreshed = client.get(f"/api/projects/{pid}/strings/{sid}").json()
    assert refreshed["status"] == "draft"
    assert refreshed["published_key"] is None
    assert refreshed["has_unpublished_changes"] is False


def test_publish_preview_fingerprint_matches_rows_during_concurrent_edit(
    client, monkeypatch, session_factory
):
    from uuid import UUID

    from sqlalchemy import update

    from app.models import StringEntry
    from app.services import publish_preview

    pid = _project(client)["id"]
    created = _create_string(client, pid, source="Reviewed source")
    root = f"/api/projects/{pid}/strings"
    scope = {"string_ids": [created["id"]]}
    load_entries = publish_preview.load_string_entries

    def edit(source_text):
        with session_factory() as writer:
            writer.execute(
                update(StringEntry)
                .where(StringEntry.id == UUID(created["id"]))
                .values(source_text=source_text)
            )
            writer.commit()

    def load_after_concurrent_edit(*args, **kwargs):
        edit("Concurrent edit")
        return load_entries(*args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(publish_preview, "load_string_entries", load_after_concurrent_edit)
        response = client.post(f"{root}/publish-preview", json=scope)
    assert response.status_code == 200, response.text
    preview = response.json()

    publish = {"action": "publish", **scope, "fingerprint": preview["fingerprint"]}
    stale = client.post(f"{root}/batch", json=publish)
    assert stale.status_code == 409, stale.text

    edit("Reviewed source")
    response = client.post(f"{root}/batch", json=publish)
    assert response.status_code == 200, response.text
    stored = client.get(f"{root}/{created['id']}").json()
    assert stored["published_source_text"] == preview["items"][0]["source_text"]


def test_publish_preview_includes_unpublished_and_pending_delete(client):
    project = _project(client)
    pid = project["id"]
    live = _create_string(
        client, pid, key="save", source="Lưu", translations={"en": "Save"}, status="public"
    )
    sid = live["id"]
    client.patch(
        f"/api/projects/{pid}/strings/{sid}",
        json={"source_text": "Lưu ngay", "translations": {"en": "Save now"}},
    )
    pending = _create_string(
        client, pid, key="gone", source="Xóa", translations={"en": "Delete"}, status="public"
    )
    client.delete(f"/api/projects/{pid}/strings/{pending['id']}")

    r = client.post(
        f"/api/projects/{pid}/strings/publish-preview",
        json={"filter": {"has_unpublished_changes": True}},
    )
    assert r.status_code == 200, r.text
    keys = {row["key"] for row in r.json()["items"]}
    assert keys == {"save", "gone"}
    by_key = {row["key"]: row for row in r.json()["items"]}
    assert by_key["save"]["has_unpublished_changes"] is True
    assert by_key["save"]["published_source_text"] == "Lưu"
    assert by_key["gone"]["pending_delete"] is True


def test_publish_preview_keeps_soft_deleted_when_selected_by_id(client):
    project = _project(client)
    pid = project["id"]
    draft = _create_string(client, pid, key="temp", source="Tạm")
    client.delete(f"/api/projects/{pid}/strings/{draft['id']}")
    tombstone = client.get(
        f"/api/projects/{pid}/strings/{draft['id']}",
    )
    assert tombstone.status_code == 200
    assert tombstone.json()["deleted_at"] is not None

    r = client.post(
        f"/api/projects/{pid}/strings/publish-preview",
        json={"string_ids": [draft["id"]]},
    )
    assert r.status_code == 200, r.text
    items = r.json()["items"]
    assert len(items) == 1
    assert items[0]["deleted_at"] is not None

    listed = client.post(
        f"/api/projects/{pid}/strings/publish-preview",
        json={"filter": {"has_unpublished_changes": True}},
    )
    assert listed.status_code == 200
    assert listed.json()["items"] == []
    assert listed.json()["fingerprint"]


def test_publish_preview_empty_selection(client):
    project = _project(client)
    r = client.post(
        f"/api/projects/{project['id']}/strings/publish-preview",
        json={},
    )
    assert r.status_code == 200, r.text
    assert r.json()["items"] == []
    assert r.json()["fingerprint"]


def test_publish_preview_paginates_filters_kind_and_matches_streaming_fingerprint(
    client, monkeypatch
):
    from app.services import publish_preview as pp

    monkeypatch.setattr(pp, "_SCAN_CHUNK_SIZE", 5)
    monkeypatch.setattr(pp, "_FINGERPRINT_SPOOL_BYTES", 256)

    project = _project(client, "Paged Preview")
    pid = project["id"]
    root = f"/api/projects/{pid}"

    # Create 20 new drafts, 20 public updates, 15 pending removals, 20 in-sync public rows = 75 total
    update_ids = []
    removal_ids = []
    for i in range(20):
        _create_string(client, pid, key=f"new.{i:02d}", source=f"Mới {i}", translations={"en": f"New {i}"})
        u = _create_string(
            client, pid, key=f"upd.{i:02d}", source=f"Cũ {i}", translations={"en": f"Old {i}"}, status="public"
        )
        update_ids.append(u["id"])
        _create_string(
            client, pid, key=f"noop.{i:02d}", source=f"Xong {i}", translations={"en": f"Done {i}"}, status="public"
        )
    for i in range(15):
        rem = _create_string(
            client, pid, key=f"rem.{i:02d}", source=f"Xóa {i}", translations={"en": f"Del {i}"}, status="public"
        )
        removal_ids.append(rem["id"])

    for i, sid in enumerate(update_ids):
        assert (
            client.patch(f"{root}/strings/{sid}", json={"translations": {"en": f"Updated {i}"}}).status_code
            == 200
        )
    for sid in removal_ids:
        assert client.delete(f"{root}/strings/{sid}").status_code == 204

    p1 = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 1, "page_size": 50},
    )
    assert p1.status_code == 200, p1.text
    body1 = p1.json()
    assert len(body1["items"]) == 50
    assert body1["total"] == 75
    assert body1["page"] == 1
    assert body1["page_size"] == 50
    assert body1["counts"] == {"new": 20, "update": 20, "removal": 15, "noop": 20}

    p2 = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 2, "page_size": 50},
    )
    assert p2.status_code == 200, p2.text
    body2 = p2.json()
    assert len(body2["items"]) == 25
    assert body2["total"] == 75
    assert body2["fingerprint"] == body1["fingerprint"]
    assert body2["counts"] == body1["counts"]

    all_keys = [row["key"] for row in body1["items"]] + [row["key"] for row in body2["items"]]
    assert len(set(all_keys)) == 75
    assert all_keys == sorted(all_keys)

    only_updates = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "kind": "update", "page": 1, "page_size": 50},
    )
    assert only_updates.status_code == 200, only_updates.text
    upd_body = only_updates.json()
    assert upd_body["total"] == 20
    assert len(upd_body["items"]) == 20
    assert all(row["key"].startswith("upd.") for row in upd_body["items"])
    assert upd_body["fingerprint"] == body1["fingerprint"]
    assert upd_body["counts"] == body1["counts"]

    # Mutate a row on page 2 -> 409 fingerprint mismatch on filter-based publish
    last_id = body2["items"][-1]["id"]
    assert (
        client.patch(f"{root}/strings/{last_id}", json={"source_text": "Changed late"}).status_code
        == 200
    )
    stale = client.post(
        f"{root}/strings/batch",
        json={"action": "publish", "filter": {}, "fingerprint": body1["fingerprint"]},
    )
    assert stale.status_code == 409
    assert stale.json()["detail"]["code"] == "publish_fingerprint_mismatch"

    fresh = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 1, "page_size": 50},
    ).json()
    published = client.post(
        f"{root}/strings/batch",
        json={"action": "publish", "filter": {}, "fingerprint": fresh["fingerprint"]},
    )
    assert published.status_code == 200, published.text
    assert published.json()["affected"] == 55
    pub_batch_id = published.json()["batch_id"]
    act_resp = client.get(f"{root}/activities", params={"batch_id": pub_batch_id, "page_size": 100})
    assert act_resp.status_code == 200
    assert act_resp.json()["total"] == 55


def test_publish_preview_order_kind_puts_changes_before_noops(client):
    project = _project(client, "Kind Order Preview")
    pid = project["id"]
    root = f"/api/projects/{pid}"

    # Keys sorted alphabetically put all noops ("a.*") before new ("z.*")
    for i in range(6):
        _create_string(
            client, pid, key=f"a.noop.{i:02d}", source="Same", translations={"en": "Same"}, status="public"
        )
    for i in range(3):
        _create_string(client, pid, key=f"z.new.{i:02d}", source="New", translations={"en": "New"})

    by_key = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 1, "page_size": 5, "order": "key"},
    ).json()
    assert [row["key"] for row in by_key["items"]] == [f"a.noop.{i:02d}" for i in range(5)]

    by_kind = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 1, "page_size": 5, "order": "kind"},
    ).json()
    assert [row["key"] for row in by_kind["items"][:3]] == [f"z.new.{i:02d}" for i in range(3)]
    assert by_kind["fingerprint"] == by_key["fingerprint"]
    assert by_kind["counts"] == by_key["counts"] == {"new": 3, "update": 0, "removal": 0, "noop": 6}


def test_scan_publish_review_matches_compute_publish_fingerprint_exactly(client, monkeypatch):
    import uuid

    from app.database import get_db
    from app.main import app
    from app.models import Project, StringEntry
    from app.services import publish_preview as pp
    from app.services.strings import compute_publish_fingerprint, load_string_entries

    monkeypatch.setattr(pp, "_SCAN_CHUNK_SIZE", 3)
    monkeypatch.setattr(pp, "_FINGERPRINT_SPOOL_BYTES", 128)

    project = _project(client, "Fingerprint Parity")
    pid = project["id"]
    root = f"/api/projects/{pid}"

    # Mix of new (Unicode), updated, pending_delete, noop, and soft-deleted rows across >3 chunks
    for i in range(4):
        _create_string(
            client,
            pid,
            key=f"new.{i}",
            source=f"Xin chào {i} 日本語",
            translations={"en": f"Hello {i}", "ja": ""},
        )
    upd = _create_string(
        client,
        pid,
        key="upd.0",
        source="Cũ",
        translations={"en": "Old", "ja": "古い"},
        status="public",
    )
    assert (
        client.patch(
            f"{root}/strings/{upd['id']}",
            json={"source_text": "Mới", "translations": {"en": "New"}},
        ).status_code
        == 200
    )
    rem = _create_string(
        client, pid, key="rem.0", source="Xóa", translations={"en": "Del"}, status="public"
    )
    assert client.delete(f"{root}/strings/{rem['id']}").status_code == 204
    tomb = _create_string(client, pid, key="tomb.0", source="Ẩn", translations={"en": "Gone"})
    assert client.delete(f"{root}/strings/{tomb['id']}").status_code == 204
    for i in range(3):
        _create_string(
            client,
            pid,
            key=f"noop.{i}",
            source=f"Ổn {i}",
            translations={"en": f"OK {i}", "ja": f"はい {i}"},
            status="public",
        )

    gen = app.dependency_overrides[get_db]()
    db = next(gen)
    try:
        proj_uuid = uuid.UUID(pid)
        proj_obj = db.get(Project, proj_uuid)
        assert proj_obj is not None
        all_ids = [
            row[0]
            for row in db.query(StringEntry.id).filter(StringEntry.project_id == proj_uuid).all()
        ]
        entries = load_string_entries(db, proj_uuid, all_ids)
        active = [e for e in entries if e.deleted_at is None and not e.pending_delete]

        scan_pub = pp.scan_publish_review(
            db, proj_obj, all_ids, include_unchanged=False, active_only=False
        )
        assert scan_pub.fingerprint == compute_publish_fingerprint(entries, include_unchanged=False)

        scan_all = pp.scan_publish_review(
            db, proj_obj, all_ids, include_unchanged=True, active_only=True
        )
        assert scan_all.fingerprint == compute_publish_fingerprint(active, include_unchanged=True)
    finally:
        try:
            next(gen)
        except StopIteration:
            pass


def test_load_and_lock_strings_compile_to_postgres_any(client):
    import uuid

    from sqlalchemy import event, select
    from sqlalchemy.dialects.postgresql import psycopg as pg_psycopg

    from app.database import get_db
    from app.main import app
    from app.models import Project, StringEntry, Translation
    from app.schemas import TranslateApplyItem
    from app.services.strings import _uuid_any
    from app.services.translate import commit_proposals

    ids = [uuid.uuid4() for _ in range(3)]
    for col in (StringEntry.id, Translation.string_id):
        stmt = select(col).where(_uuid_any(col, ids, "test_ids"))
        sql = str(stmt.compile(dialect=pg_psycopg.dialect()))
        assert "= ANY" in sql
        assert " IN (" not in sql

    project = _project(client, "Translate ANY SQL")
    pid = project["id"]
    s1 = _create_string(client, pid, key="k1", source="Xin chào")

    gen = app.dependency_overrides[get_db]()
    db = next(gen)
    statements: list[str] = []

    def _record(_conn, _cursor, statement, _params, _context, _executemany):
        statements.append(statement)

    engine = db.get_bind()
    event.listen(engine, "before_cursor_execute", _record)
    try:
        proj_obj = db.get(Project, uuid.UUID(pid))
        assert proj_obj is not None
        commit_proposals(
            db,
            proj_obj,
            [
                TranslateApplyItem(
                    string_id=uuid.UUID(s1["id"]),
                    expected_source_text="Xin chào",
                    translations={"en": "Hello"},
                )
            ],
        )
    finally:
        event.remove(engine, "before_cursor_execute", _record)
        try:
            next(gen)
        except StopIteration:
            pass

    string_selects = [s for s in statements if "FROM strings" in s and "WHERE" in s]
    assert string_selects
    assert all("= ANY" in s and " IN (" not in s for s in string_selects)


def test_publish_preview_clamps_out_of_range_page(client):
    project = _project(client, "Clamp Page")
    pid = project["id"]
    root = f"/api/projects/{pid}"

    # Empty preview clamps page=5 to page=1
    empty = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 5, "page_size": 2},
    )
    assert empty.status_code == 200
    assert empty.json()["page"] == 1
    assert empty.json()["total"] == 0
    assert empty.json()["items"] == []

    for i in range(3):
        _create_string(client, pid, key=f"k.{i:02d}", source=f"Source {i}")

    # 3 rows with page_size=2 -> max_page=2; requesting page=5 returns page=2 with the last row
    clamped = client.post(
        f"{root}/strings/publish-preview",
        json={"filter": {}, "page": 5, "page_size": 2},
    )
    assert clamped.status_code == 200
    body = clamped.json()
    assert body["total"] == 3
    assert body["page"] == 2
    assert [row["key"] for row in body["items"]] == ["k.02"]
