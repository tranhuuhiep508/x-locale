"""CLI import safety is distinct from the general JSON upload workflow."""

from __future__ import annotations

import uuid

import pytest

from app.models import Project
from tests.helpers import (
    checked_payload,
    json_upload,
    make_project,
    publish_strings,
    source_versions,
)


def _catalog_snapshot(client, pid):
    root = f"/api/projects/{pid}"
    return {
        "strings": client.get(f"{root}/strings", params={"deleted": False}).json(),
        "deleted": client.get(f"{root}/strings", params={"deleted": True}).json(),
        "modules": client.get(f"{root}/modules").json(),
        "activities": client.get(f"{root}/activities").json(),
        "state": client.get(f"{root}/sync-state", params={"layout": "flat"}).json(),
    }


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("deletion", ["pending", "tombstone"])
@pytest.mark.parametrize("changed", [False, True])
@pytest.mark.parametrize(
    "dry_run,partial", [(False, False), (False, True), (True, False), (True, True)]
)
def test_cli_rejects_entire_deleted_key_import(client, layout, deletion, changed, dry_run, partial):
    project = make_project(client, "Safe Push", layout=layout)
    pid = project["id"]
    root = f"/api/projects/{pid}"
    row = client.post(f"{root}/strings", json={"key": "gone", "source_text": "Old"}).json()
    if deletion == "pending":
        publish_strings(client, pid, [row["id"]])
    assert client.delete(f"{root}/strings/{row['id']}").status_code == 204
    before = _catalog_snapshot(client, pid)
    values = {"fresh": "New", "gone": "Changed" if changed else "Old"}
    payload = (
        {"strings": values} if layout == "flat" else {"modules": {"newmodule": {"vi": values}}}
    )
    response = client.post(
        f"{root}/strings/import", params={"dry_run": dry_run, "partial": partial}, json=payload
    )
    assert response.status_code == 409, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "push_deleted_keys"
    field = "pending_remove" if deletion == "pending" else "tombstones"
    assert detail[field] == (["gone"] if layout == "flat" else ["_unassigned/gone"])
    assert "Restore" in detail["message"]
    assert _catalog_snapshot(client, pid) == before


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("dry_run", [False, True])
def test_cli_base_language_mismatch_is_atomic(client, layout, dry_run):
    project = make_project(client, "Wrong Base", layout=layout)
    pid = project["id"]
    before = _catalog_snapshot(client, pid)
    values = {"hello": "English"}
    payload = {"strings": values} if layout == "flat" else {"modules": {"auth": {"en": values}}}
    payload["base_language"] = "en"
    response = client.post(
        f"/api/projects/{pid}/strings/import", params={"dry_run": dry_run}, json=payload
    )
    assert response.status_code == 409, response.text
    assert response.json()["detail"]["code"] == "base_language_mismatch"
    assert response.json()["detail"]["expected"] == "vi"
    assert _catalog_snapshot(client, pid) == before


@pytest.mark.parametrize("deletion", ["pending", "tombstone"])
def test_general_json_upload_still_restores(client, deletion):
    project = make_project(client, "UI Restore")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    row = client.post(f"{root}/strings", json={"key": "gone", "source_text": "Old"}).json()
    if deletion == "pending":
        publish_strings(client, pid, [row["id"]])
    client.delete(f"{root}/strings/{row['id']}")
    response = client.post(f"{root}/import", files=json_upload({"gone": "Restored"}))
    assert response.status_code == 200, response.text
    restored = client.get(f"{root}/strings/{row['id']}").json()
    assert restored["deleted_at"] is None
    assert not restored["pending_delete"]
    assert restored["source_text"] == "Restored"


def test_recreated_live_key_shadows_old_tombstone(client):
    project = make_project(client, "Recreated")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    module = client.post(f"{root}/modules", json={"slug": "auth", "name": "Auth"}).json()
    old = client.post(
        f"{root}/strings", json={"key": "same", "source_text": "Old", "module_id": module["id"]}
    ).json()
    client.delete(f"{root}/strings/{old['id']}")
    live = client.post(f"{root}/strings", json={"key": "same", "source_text": "Replacement"}).json()
    for layout in ("flat", "modular"):
        state = client.get(f"{root}/sync-state", params={"layout": layout}).json()
        assert state["tombstones"] == []
        assert state["locales"] == ["vi", "en"]
    response = client.post(
        f"{root}/strings/import/checked",
        json=checked_payload(
            client,
            f"/api/projects/{pid}",
            {"strings": {"same": "Updated"}},
            {"same": "Replacement"},
        ),
    )
    assert response.status_code == 200, response.text
    assert client.get(f"{root}/strings/{live['id']}").json()["source_text"] == "Updated"
    assert client.get(f"{root}/strings/{old['id']}").json()["deleted_at"] is not None


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_base_language_in_targets_has_unique_sync_and_export_locales(client, session_factory, layout):
    project = make_project(client, "Overlapping Locales", targets=["en", "vi", "ja"], layout=layout)
    assert project["target_languages"] == ["en", "ja"]
    # Existing projects can still have an overlapping target list in storage.
    with session_factory() as db:
        db.get(Project, uuid.UUID(project["id"])).target_languages = ["en", "vi", "ja"]
        db.commit()
    root = f"/api/projects/{project['id']}"
    values = {"hello": "Xin chào"}
    payload = (
        {"strings": values} if layout == "flat" else {"modules": {"auth": {"vi": values}}}
    )
    response = client.post(f"{root}/strings/import", json=payload)
    assert response.status_code == 200, response.text
    row = client.get(f"{root}/strings").json()["items"][0]
    publish_strings(client, project["id"], [row["id"]])
    for stage in ("draft", "public"):
        state = client.get(f"{root}/sync-state", params={"layout": layout, "stage": stage})
        assert state.status_code == 200, state.text
        assert state.json()["locales"] == ["vi", "en", "ja"]
        for locale in (None, "vi", "en"):
            params = {"layout": layout, "stage": stage}
            if locale:
                params["locale"] = locale
            exported = client.get(f"{root}/export", params=params)
            assert exported.status_code == 200, exported.text
            data = exported.json()
            expected = [locale] if locale else ["vi", "en", "ja"]
            maps = data if layout == "flat" else data["modules"]["auth"]
            assert list(maps) == expected
            if "vi" in expected:
                assert maps["vi"] == values
            if layout == "modular":
                assert data["manifest"]["locales"] == expected
                assert list(data["unassigned"]) == expected


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("value", ["", "  "])
def test_empty_source_create_preview_update_and_public_snapshot(client, layout, value):
    project = make_project(client, "Empty Source", layout=layout)
    pid = project["id"]
    root = f"/api/projects/{pid}"

    def payload(text):
        data = (
            {"strings": {"blank": text}}
            if layout == "flat"
            else {"modules": {"auth": {"vi": {"blank": text}}}}
        )
        return {**data, "base_language": "vi"}

    preview = client.post(f"{root}/strings/import", params={"dry_run": True}, json=payload(value))
    assert preview.status_code == 200, preview.text
    assert preview.json()["diff"]["create"][0]["source_text"] == value
    created = client.post(f"{root}/strings/import", json=payload(value))
    assert created.status_code == 200, created.text
    row = client.get(f"{root}/strings").json()["items"][0]
    assert row["source_text"] == value
    publish_strings(client, pid, [row["id"]])
    for stage in ("draft", "public"):
        export = client.get(f"{root}/export", params={"layout": layout, "stage": stage}).json()
        base = export["vi"] if layout == "flat" else export["modules"]["auth"]["vi"]
        assert base["blank"] == value
    label = "blank" if layout == "flat" else "auth/blank"
    path = f"{root}/strings/import/checked"
    assert (
        client.post(
            path,
            json=checked_payload(
                client, f"/api/projects/{pid}", payload("Working"), {label: value}
            ),
        ).status_code
        == 200
    )
    updated_preview = client.post(
        f"{root}/strings/import", params={"dry_run": True}, json=payload(value)
    )
    assert updated_preview.json()["diff"]["update"][0]["source_text"] == value
    assert (
        client.post(
            path,
            json=checked_payload(
                client, f"/api/projects/{pid}", payload(value), {label: "Working"}
            ),
        ).status_code
        == 200
    )
    assert client.get(f"{root}/strings/{row['id']}").json()["source_text"] == value


def test_target_only_upload_retains_source_fallback(client):
    project = make_project(client, "Target Only")
    pid = project["id"]
    response = client.post(
        f"/api/projects/{pid}/import", files=json_upload({"en": {"hello": "Hello"}})
    )
    assert response.status_code == 200, response.text
    assert client.get(f"/api/projects/{pid}/strings").json()["items"][0]["source_text"] == "hello"


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_partial_cli_import_loads_only_submitted_keys(client, database_engine, layout):
    from sqlalchemy import event

    project = make_project(client, "Bounded Push", layout=layout)
    pid = project["id"]
    initial = {f"key{i}": "Before" for i in range(25)}
    body = {"strings": initial} if layout == "flat" else {"modules": {"auth": {"vi": initial}}}
    assert client.post(f"/api/projects/{pid}/strings/import", json=body).status_code == 200
    loaded = []

    def tracked(_conn, _cursor, _statement, parameters, _context, _many):
        if "import_keys" in parameters:
            loaded.append(parameters["import_keys"])

    values = {"key1": "After"}
    body = {"strings": values} if layout == "flat" else {"modules": {"auth": {"vi": values}}}
    event.listen(database_engine, "before_cursor_execute", tracked)
    try:
        response = client.post(
            f"/api/projects/{pid}/strings/import/checked",
            params={"partial": True},
            json=checked_payload(
                client,
                f"/api/projects/{pid}",
                body,
                {"key1" if layout == "flat" else "auth/key1": "Before"},
            ),
        )
    finally:
        event.remove(database_engine, "before_cursor_execute", tracked)
    assert response.status_code == 200, response.text
    # Module/string lock reads and the three scoped catalog reads stay bounded.
    assert loaded == [["key1"]] * 5
    assert response.json()["diff"]["orphan_count"] == 0


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_legacy_client_can_create_and_repeat_but_cannot_overwrite(client, layout):
    pid = make_project(client, layout=layout)["id"]
    path = f"/api/projects/{pid}/strings/import"

    def payload(values):
        if layout == "flat":
            return {"strings": values}
        return {"modules": {"auth": {"vi": values}}}

    initial = payload({"title": "New draft"})
    assert client.post(path, json=initial).json()["created"] == 1
    assert client.post(path, json=initial).json()["updated"] == 0
    before = _catalog_snapshot(client, pid)
    update = payload({"fresh": "New", "title": "Old branch"})
    # Even extra fields on the old endpoint cannot enable unchecked updates.
    response = client.post(path, json={**update, "expected_sources": {}}, params={"partial": True})
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "cli_upgrade_required"
    assert _catalog_snapshot(client, pid) == before


@pytest.mark.parametrize("dry_run", [False, True])
def test_checked_push_rejects_changed_missing_and_concurrently_created_keys(client, dry_run):
    pid = make_project(client, layout="flat")["id"]
    path = f"/api/projects/{pid}/strings/import"
    existing = {"title": "Old", "missing": "Here before", "same": ""}
    assert client.post(path, json={"strings": existing}).status_code == 200
    payload = checked_payload(
        client,
        f"/api/projects/{pid}",
        {"strings": dict.fromkeys(["fresh", "same", "added", "title", "missing"], "Local")},
        {"same": "", "title": "Old", "missing": "Here before"},
    )
    root = f"/api/projects/{pid}/strings"
    rows = {row["key"]: row["id"] for row in client.get(root).json()["items"]}
    client.patch(f"{root}/{rows['title']}", json={"source_text": "New draft"}).raise_for_status()
    client.patch(f"{root}/{rows['missing']}", json={"key": "renamed"}).raise_for_status()
    client.post(path, json={"strings": {"added": "Added elsewhere"}}).raise_for_status()
    before = _catalog_snapshot(client, pid)
    response = client.post(f"{path}/checked", json=payload, params={"dry_run": dry_run})
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["code"] == "stale_cli_push"
    assert {item["key"] for item in detail["conflicts"]} == {"added", "title", "missing"}
    assert _catalog_snapshot(client, pid) == before


@pytest.mark.parametrize(
    "expected", [None, {}, {"title": "bad"}, {"title": "a" * 64}, {"title": None, "extra": None}]
)
def test_checked_push_requires_exact_expectations(client, expected):
    pid = make_project(client)["id"]
    body = {"strings": {"title": "New"}, "base_language": "vi"}
    if expected is not None:
        body["expected_sources"] = expected
    response = client.post(f"/api/projects/{pid}/strings/import/checked", json=body)
    assert response.status_code == 422


def test_checked_push_rejects_target_locales_and_ambiguous_payloads(client):
    pid = make_project(client)["id"]
    path = f"/api/projects/{pid}/strings/import/checked"
    request = checked_payload(
        client, f"/api/projects/{pid}", {"modules": {"auth": {"vi": {"title": "New"}}}}, {}
    )
    assert client.post(path, json={**request, "strings": {}}).status_code == 422
    request["modules"]["auth"]["en"] = {"title": "Unchecked translation"}
    assert client.post(path, json=request).status_code == 422


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_checked_review_invalidated_by_bulk_edit_then_undo(client, layout):
    pid = make_project(client, layout=layout)["id"]
    root = f"/api/projects/{pid}"
    label = "auth/name" if layout == "modular" else "name"

    def payload(values):
        if layout == "flat":
            return {"strings": values}
        return {"modules": {"auth": {"vi": values}}}

    client.post(f"{root}/strings/import", json=payload({"name": "Open"})).raise_for_status()
    path = f"{root}/strings/import/checked"
    review = checked_payload(
        client, root, payload({"name": "Local", "extra": "Fresh"}), {label: "Open"}
    )
    first = review["expected_sources"][label]
    edit = checked_payload(client, root, payload({"name": "Closed"}), {label: "Open"})
    batch = client.post(path, json=edit).raise_for_status().json()["batch_id"]
    changed = source_versions(client, root, layout)[label]
    assert changed["source_revision"] > first["source_revision"]
    client.post(f"{root}/activities/batch/{batch}/revert").raise_for_status()
    restored = source_versions(client, root, layout)[label]
    assert restored["string_id"] == first["string_id"]
    assert restored["source_revision"] > changed["source_revision"]
    assert client.get(f"{root}/strings/{first['string_id']}").json()["source_text"] == "Open"
    before = _catalog_snapshot(client, pid)
    rejected = client.post(path, json=review, params={"partial": True})
    assert rejected.status_code == 409
    assert rejected.json()["detail"]["code"] == "stale_cli_push"
    assert _catalog_snapshot(client, pid) == before


def test_source_versions_are_opt_in_and_only_for_draft_source_exports(client):
    pid = make_project(client, layout="flat")["id"]
    root = f"/api/projects/{pid}"
    client.post(f"{root}/strings/import", json={"strings": {"name": ""}}).raise_for_status()
    row = client.get(f"{root}/strings").json()["items"][0]
    export = f"{root}/export"
    plain = client.get(export, params={"locale": "vi"}).json()
    assert plain == {"vi": {"name": ""}}
    reviewed = client.get(export, params={"locale": "vi", "source_versions": True}).json()
    assert reviewed["export"] == plain
    assert reviewed["source_versions"] == {"name": {"string_id": row["id"], "source_revision": 1}}
    for options in [{"stage": "public"}, {"locale": "en"}, {"format": "xlsx"}]:
        assert client.get(export, params={**options, "source_versions": True}).status_code == 400


def test_checked_push_still_checks_hash_with_matching_id_and_revision(client):
    root = f"/api/projects/{make_project(client, layout='flat')['id']}"
    client.post(f"{root}/strings/import", json={"strings": {"key": "Current"}}).raise_for_status()
    payload = checked_payload(client, root, {"strings": {"key": "Local"}}, {"key": "Stale"})
    response = client.post(f"{root}/strings/import/checked", json=payload)
    assert response.status_code == 409
    assert client.get(f"{root}/export", params={"locale": "vi"}).json()["vi"]["key"] == "Current"
