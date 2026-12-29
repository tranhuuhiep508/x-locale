"""CLI import safety is distinct from the general JSON upload workflow."""

from __future__ import annotations

import uuid

import pytest

from app.models import Project
from tests.helpers import json_upload, make_project, publish_strings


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
    response = client.post(f"{root}/strings/import", json={"strings": {"same": "Updated"}})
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
    client.post(f"{root}/strings/import", json=payload("Working"))
    updated_preview = client.post(
        f"{root}/strings/import", params={"dry_run": True}, json=payload(value)
    )
    assert updated_preview.json()["diff"]["update"][0]["source_text"] == value
    client.post(f"{root}/strings/import", json=payload(value))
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
            f"/api/projects/{pid}/strings/import", params={"partial": True}, json=body
        )
    finally:
        event.remove(database_engine, "before_cursor_execute", tracked)
    assert response.status_code == 200, response.text
    # Module/string lock reads and the three scoped catalog reads stay bounded.
    assert loaded == [["key1"]] * 5
    assert response.json()["diff"]["orphan_count"] == 0


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_sync_state_include_keys_is_opt_in_and_disjoint_from_deletes(client, layout):
    project = make_project(client, "Include Keys", layout=layout)
    pid = project["id"]
    root = f"/api/projects/{pid}"
    module_id = None
    if layout == "modular":
        module_id = client.post(f"{root}/modules", json={"slug": "auth", "name": "Auth"}).json()[
            "id"
        ]

    def add(key, text, mod=module_id):
        body = {"key": key, "source_text": text}
        if mod is not None:
            body["module_id"] = mod
        return client.post(f"{root}/strings", json=body).json()

    live_draft = add("draft_only", "Draft")
    live_pub = add("live_pub", "Published")
    renamed = add("old_pub", "Before rename")
    pending = add("soon_gone", "Pending")
    buried = add("buried", "Buried")
    unassigned = add("loose", "Loose", mod=None) if layout == "modular" else None

    publish_strings(client, pid, [live_pub["id"], renamed["id"], pending["id"]])
    client.patch(f"{root}/strings/{renamed['id']}", json={"key": "new_draft"}).raise_for_status()
    assert client.delete(f"{root}/strings/{pending['id']}").status_code == 204
    assert client.delete(f"{root}/strings/{buried['id']}").status_code == 204

    default_state = client.get(f"{root}/sync-state", params={"layout": layout}).json()
    assert "keys" not in default_state
    assert "published_only" not in default_state

    draft_state = client.get(
        f"{root}/sync-state", params={"layout": layout, "stage": "draft", "include_keys": True}
    ).json()
    prefix = "auth/" if layout == "modular" else ""
    expected_draft = sorted(
        [f"{prefix}{live_draft['key']}", f"{prefix}{live_pub['key']}", f"{prefix}new_draft"]
        + ([f"_unassigned/{unassigned['key']}"] if unassigned else [])
    )
    assert draft_state["keys"] == expected_draft
    assert draft_state["published_only"] == [f"{prefix}old_pub"]
    assert draft_state["pending_remove"] == [f"{prefix}soon_gone"]
    assert draft_state["tombstones"] == [f"{prefix}buried"]
    assert set(draft_state["keys"]).isdisjoint(draft_state["pending_remove"])
    assert set(draft_state["keys"]).isdisjoint(draft_state["tombstones"])
    assert set(draft_state["published_only"]).isdisjoint(draft_state["keys"])
    assert set(draft_state["published_only"]).isdisjoint(draft_state["pending_remove"])
    assert set(draft_state["published_only"]).isdisjoint(draft_state["tombstones"])

    pub_only_state = client.get(
        f"{root}/sync-state",
        params={"layout": layout, "stage": "draft", "include_published_only": True},
    ).json()
    assert "keys" not in pub_only_state
    assert pub_only_state["published_only"] == [f"{prefix}old_pub"]

    public_state = client.get(
        f"{root}/sync-state", params={"layout": layout, "stage": "public", "include_keys": True}
    ).json()
    assert public_state["keys"] == sorted(
        [f"{prefix}live_pub", f"{prefix}old_pub", f"{prefix}soon_gone"]
    )
    assert public_state["published_only"] == []

    # Reusing the old published key as a live draft string removes it from published_only.
    add("old_pub", "Reused in draft")
    reused_state = client.get(
        f"{root}/sync-state", params={"layout": layout, "stage": "draft", "include_keys": True}
    ).json()
    assert reused_state["published_only"] == []
    assert f"{prefix}old_pub" in reused_state["keys"]


def test_sync_state_published_only_tracks_moved_modular_strings(client):
    project = make_project(client, "Moved Published", layout="modular")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    auth = client.post(f"{root}/modules", json={"slug": "auth", "name": "Auth"}).json()["id"]
    home = client.post(f"{root}/modules", json={"slug": "home", "name": "Home"}).json()["id"]
    moved = client.post(
        f"{root}/strings",
        json={"key": "banner", "source_text": "Banner", "module_id": auth},
    ).json()
    publish_strings(client, pid, [moved["id"]])
    client.patch(f"{root}/strings/{moved['id']}", json={"module_id": home}).raise_for_status()

    state = client.get(
        f"{root}/sync-state", params={"layout": "modular", "stage": "draft", "include_keys": True}
    ).json()
    assert state["keys"] == ["home/banner"]
    assert state["published_only"] == ["auth/banner"]


def test_cli_sync_endpoints_require_min_cli_version(client):
    project = make_project(client, "CLI Version Guard", layout="flat")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    client.post(f"{root}/strings", json={"key": "keep", "source_text": "Remote"}).raise_for_status()
    raw_key = client.post(f"{root}/api-keys", json={"name": "cli"}).json()["key"]

    # Outdated or missing X-CLI-Version on API-key sync-state (both stages) and strings/import -> 426.
    for bad_headers in [
        {"X-API-Key": raw_key},
        {"X-API-Key": raw_key, "X-CLI-Version": ""},
        {"X-API-Key": raw_key, "X-CLI-Version": "0.2.0"},
        {"X-API-Key": raw_key, "X-CLI-Version": "0.2.99"},
        {"X-API-Key": raw_key, "X-CLI-Version": "0.3.0-rc.1"},
        {"X-API-Key": raw_key, "X-CLI-Version": "invalid"},
        {"X-API-Key": raw_key, "X-CLI-Version": "9" * 5000 + ".0.0"},
        {"X-API-Key": raw_key, "X-CLI-Version": "1." + "0" * 100 + ".0"},
    ]:
        for stage in ("draft", "public"):
            res = client.get(f"{root}/sync-state", params={"stage": stage}, headers=bad_headers)
            assert res.status_code == 426, (bad_headers, stage, res.text)
            detail = res.json()["detail"]
            assert detail["code"] == "cli_upgrade_required"
            assert detail["min_version"] == "0.3.0"

        push = client.post(
            f"{root}/strings/import",
            json={"strings": {"keep": "Overwritten by old CLI"}},
            headers=bad_headers,
        )
        assert push.status_code == 426, (bad_headers, push.text)
        assert push.json()["detail"]["code"] == "cli_upgrade_required"

    # Explicit outdated X-CLI-Version header is rejected even without X-API-Key.
    assert (
        client.get(f"{root}/sync-state", headers={"X-CLI-Version": "0.2.0"}).status_code == 426
    )
    assert (
        client.post(
            f"{root}/strings/import",
            json={"strings": {"keep": "Nope"}},
            headers={"X-CLI-Version": "0.2.0"},
        ).status_code
        == 426
    )

    # Zero writes occurred from rejected requests.
    items = {item["key"]: item for item in client.get(f"{root}/strings").json()["items"]}
    assert items["keep"]["source_text"] == "Remote"

    # Read-only runtime/bootstrap endpoints remain accessible with just X-API-Key.
    assert client.get("/api/bootstrap", headers={"X-API-Key": raw_key}).status_code == 200
    assert client.get(f"{root}/export", headers={"X-API-Key": raw_key}).status_code == 200
    assert (
        client.get(f"{root}/translations.json", headers={"X-API-Key": raw_key}).status_code == 200
    )

    # Supported CLI versions (>= 0.3.0) succeed.
    for good_version in ("0.3.0", "0.3.1", "0.4.0-rc.1", "1.0.0", "0.3.0+build.1"):
        headers = {"X-API-Key": raw_key, "X-CLI-Version": good_version}
        assert client.get(f"{root}/sync-state", headers=headers).status_code == 200
        res = client.post(
            f"{root}/strings/import",
            params={"partial": True, "create_only": True},
            json={"strings": {"keep": "Ignored"}},
            headers=headers,
        )
        assert res.status_code == 200, (good_version, res.text)


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("dry_run", [False, True])
def test_cli_import_create_only_skips_existing_without_writes_or_activities(client, layout, dry_run):
    project = make_project(client, "Create Only", layout=layout)
    pid = project["id"]
    root = f"/api/projects/{pid}"
    seed = {"existing": "Remote value"}
    body = {"strings": seed} if layout == "flat" else {"modules": {"auth": {"vi": seed}}}
    assert client.post(f"{root}/strings/import", json=body).status_code == 200
    before_activities = len(client.get(f"{root}/activities").json()["items"])

    mixed = {"existing": "Stale local value", "brand_new": "New value"}
    push_body = {"strings": mixed} if layout == "flat" else {"modules": {"auth": {"vi": mixed}}}
    response = client.post(
        f"{root}/strings/import",
        params={"partial": True, "create_only": True, "dry_run": dry_run},
        json=push_body,
    )
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["updated"] == 0
    assert result["diff"]["update_count"] == 0
    assert result["diff"]["create_count"] == 1
    assert result["created"] == (0 if dry_run else 1)

    items = {item["key"]: item for item in client.get(f"{root}/strings").json()["items"]}
    assert items["existing"]["source_text"] == "Remote value"
    after_activities = len(client.get(f"{root}/activities").json()["items"])
    if dry_run:
        assert "brand_new" not in items
        assert after_activities == before_activities
    else:
        assert items["brand_new"]["source_text"] == "New value"
        # Only the newly created key produces an activity row.
        assert after_activities == before_activities + 1


def test_cli_import_create_only_respects_duplicate_policy_and_deleted_keys(client):
    project = make_project(client, "Create Only Policy", layout="modular")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    auth = client.post(f"{root}/modules", json={"slug": "auth", "name": "Auth"}).json()
    client.post(
        f"{root}/strings",
        json={"key": "title", "source_text": "Auth", "module_id": auth["id"]},
    ).raise_for_status()
    gone = client.post(
        f"{root}/strings",
        json={"key": "gone", "source_text": "Gone", "module_id": auth["id"]},
    ).json()
    assert client.delete(f"{root}/strings/{gone['id']}").status_code == 204

    collision = client.post(
        f"{root}/strings/import",
        params={"partial": True, "create_only": True},
        json={"modules": {"home": {"vi": {"title": "Home"}}}},
    )
    assert collision.status_code == 409

    deleted = client.post(
        f"{root}/strings/import",
        params={"partial": True, "create_only": True},
        json={"modules": {"auth": {"vi": {"gone": "Revive"}}}},
    )
    assert deleted.status_code == 409
    assert deleted.json()["detail"]["code"] == "push_deleted_keys"


def test_cli_import_create_only_works_in_async_job(client, monkeypatch):
    import time

    monkeypatch.setattr("app.services.jobs.settings.import_async_threshold", 1)
    project = make_project(client, "Async Create Only", layout="flat")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    client.post(f"{root}/strings", json={"key": "existing", "source_text": "Keep"}).raise_for_status()

    accepted = client.post(
        f"{root}/strings/import",
        params={"partial": True, "create_only": True},
        headers={"Prefer": "respond-async"},
        json={"strings": {"existing": "Stale", "fresh": "Added"}},
    )
    assert accepted.status_code == 202, accepted.text
    job_id = accepted.json()["job_id"]
    deadline = time.monotonic() + 10
    job = client.get(f"/api/jobs/{job_id}").json()
    while job["status"] in ("queued", "running") and time.monotonic() < deadline:
        time.sleep(0.05)
        job = client.get(f"/api/jobs/{job_id}").json()
    assert job["status"] == "completed", job
    assert job["result"]["created"] == 1
    assert job["result"]["updated"] == 0

    items = {item["key"]: item for item in client.get(f"{root}/strings").json()["items"]}
    assert items["existing"]["source_text"] == "Keep"
    assert items["fresh"]["source_text"] == "Added"


def test_sync_state_omits_source_text_columns(client, database_engine):
    from sqlalchemy import event

    project = make_project(client, "Light Sync State", layout="flat")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    client.post(f"{root}/strings", json={"key": "hello", "source_text": "Long copy"}).raise_for_status()

    statements = []

    def tracked(_conn, _cursor, statement, _parameters, _context, _many):
        if "FROM strings" in statement:
            statements.append(statement)

    event.listen(database_engine, "before_cursor_execute", tracked)
    try:
        res = client.get(
            f"{root}/sync-state", params={"layout": "flat", "stage": "draft", "include_keys": True}
        )
    finally:
        event.remove(database_engine, "before_cursor_execute", tracked)

    assert res.status_code == 200, res.text
    assert res.json()["keys"] == ["hello"]
    assert statements
    assert all("source_text" not in sql and "published_source_text" not in sql for sql in statements)


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_imports_reject_empty_string_key(client, layout):
    project = make_project(client, "No Empty Key", layout=layout)
    pid = project["id"]
    root = f"/api/projects/{pid}"
    cli_payload = (
        {"strings": {"": "Empty"}}
        if layout == "flat"
        else {"modules": {"auth": {"vi": {"": "Empty"}}}}
    )
    cli_res = client.post(f"{root}/strings/import", json=cli_payload)
    assert cli_res.status_code == 400, cli_res.text
    assert "empty" in cli_res.json()["detail"].lower()

    upload_res = client.post(f"{root}/import", files=json_upload({"": "Empty"}))
    assert upload_res.status_code == 400, upload_res.text
    assert "empty" in upload_res.json()["detail"].lower()
    assert client.get(f"{root}/strings").json()["items"] == []


def test_sync_state_and_create_only_with_allow_duplicate_keys(client):
    project = make_project(client, "Duplicate Keys Sync", layout="modular")
    pid = project["id"]
    root = f"/api/projects/{pid}"
    client.patch(root, json={"allow_duplicate_keys": True}).raise_for_status()
    auth = client.post(f"{root}/modules", json={"slug": "auth", "name": "Auth"}).json()["id"]
    home = client.post(f"{root}/modules", json={"slug": "home", "name": "Home"}).json()["id"]

    auth_title = client.post(
        f"{root}/strings", json={"key": "title", "source_text": "Auth title", "module_id": auth}
    ).json()
    auth_shared = client.post(
        f"{root}/strings", json={"key": "shared", "source_text": "Auth shared", "module_id": auth}
    ).json()
    home_shared = client.post(
        f"{root}/strings", json={"key": "shared", "source_text": "Home shared", "module_id": home}
    ).json()
    auth_gone = client.post(
        f"{root}/strings", json={"key": "gone", "source_text": "Auth gone", "module_id": auth}
    ).json()
    home_gone = client.post(
        f"{root}/strings", json={"key": "gone", "source_text": "Home gone", "module_id": home}
    ).json()

    publish_strings(client, pid, [auth_shared["id"], home_shared["id"]])
    client.patch(
        f"{root}/strings/{auth_shared['id']}", json={"key": "auth_renamed"}
    ).raise_for_status()
    assert client.delete(f"{root}/strings/{auth_gone['id']}").status_code == 204

    state = client.get(
        f"{root}/sync-state",
        params={"layout": "modular", "stage": "draft", "include_keys": True},
    ).json()
    assert state["allow_duplicate_keys"] is True
    assert state["keys"] == ["auth/auth_renamed", "auth/title", "home/gone", "home/shared"]
    assert state["published_only"] == ["auth/shared"]
    assert state["tombstones"] == ["auth/gone"]

    pub_only = client.get(
        f"{root}/sync-state",
        params={"layout": "modular", "stage": "draft", "include_published_only": True},
    ).json()
    assert "keys" not in pub_only
    assert pub_only["published_only"] == ["auth/shared"]

    # create_only skips existing auth/title and home/gone while creating home/title.
    pushed = client.post(
        f"{root}/strings/import",
        params={"partial": True, "create_only": True},
        json={
            "modules": {
                "auth": {"vi": {"title": "Stale auth"}},
                "home": {"vi": {"title": "New home", "gone": "Stale home gone"}},
            }
        },
    )
    assert pushed.status_code == 200, pushed.text
    result = pushed.json()
    assert result["created"] == 1
    assert result["updated"] == 0
    assert [item["key"] for item in result["diff"]["create"]] == ["home/title"]

    assert client.get(f"{root}/strings/{auth_title['id']}").json()["source_text"] == "Auth title"
    assert client.get(f"{root}/strings/{home_gone['id']}").json()["source_text"] == "Home gone"
    assert client.get(f"{root}/strings/{auth_gone['id']}").json()["deleted_at"] is not None
    exported = client.get(f"{root}/export", params={"layout": "modular"}).json()
    assert exported["modules"]["home"]["vi"]["title"] == "New home"


