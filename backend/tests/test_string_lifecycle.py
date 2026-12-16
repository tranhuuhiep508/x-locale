"""Lifecycle is exclusive and matches what the publication workflow can ship."""

import uuid

import pytest

from app.models import StringEntry, TranslationStatus
from tests.helpers import make_project, preview_publish

QUEUE = "draft,changed,deleting"


def create(client, url, key, *, public=False, translation=""):
    response = client.post(
        url,
        json={
            "key": key,
            "source_text": key,
            "status": "public" if public else "draft",
            "translations": {"en": translation},
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["id"]


def keys(client, url, **filters):
    response = client.get(url, params=filters)
    assert response.status_code == 200, response.text
    rows = response.json()["items"]
    assert response.json()["total"] == len(rows)
    return {row["key"]: row["state"] for row in rows}


def test_filter_partition_and_publish_parity(client):
    pid = make_project(client)["id"]
    url = f"/api/projects/{pid}/strings"
    create(client, url, "new")
    create(client, url, "clean", public=True)
    edited = create(client, url, "edited", public=True)
    client.patch(f"{url}/{edited}", json={"source_text": "changed"})
    for key in ("unpublished", "unpublished-edit"):
        sid = create(client, url, key, public=True)
        client.patch(f"{url}/{sid}", json={"status": "draft"})
        if key == "unpublished-edit":
            client.patch(f"{url}/{sid}", json={"source_text": "new source"})
    removed = create(client, url, "removed", public=True)
    gone = create(client, url, "gone")
    deletion = client.post(f"{url}/batch", json={"action": "delete", "string_ids": [removed, gone]})
    batch_id = deletion.json()["batch_id"]
    live = {
        "new": "draft",
        "clean": "published",
        "unpublished": "draft",
        "unpublished-edit": "draft",
        "edited": "changed",
        "removed": "deleting",
    }
    assert keys(client, url) == live
    all_rows = {**live, "gone": "deleted"}
    for state in set(all_rows.values()):
        assert keys(client, url, state=state) == {k: s for k, s in all_rows.items() if s == state}
    assert keys(client, url, state="deleted,changed") == {"gone": "deleted", "edited": "changed"}
    assert keys(client, url, batch_id=batch_id) == {"gone": "deleted", "removed": "deleting"}
    assert keys(client, url, batch_id=batch_id, state="deleted") == {"gone": "deleted"}
    assert keys(client, url, batch_id=batch_id, state=QUEUE) == {"removed": "deleting"}
    queue = keys(client, url, state=QUEUE)
    assert queue == {k: v for k, v in live.items() if k != "clean"}
    preview = preview_publish(client, pid, filt={"state": QUEUE})
    assert {row["key"]: row["state"] for row in preview["items"]} == queue
    assert preview["counts"] == {"new": 2, "update": 2, "removal": 1, "noop": 0}
    assert preview["fingerprint"] == preview_publish(client, pid, filt={})["fingerprint"]
    result = client.post(
        f"{url}/batch",
        json={
            "action": "publish",
            "filter": {"state": QUEUE},
            "fingerprint": preview["fingerprint"],
        },
    )
    assert result.json()["affected"] == len(queue)
    assert keys(client, url, state=QUEUE) == {}
    assert keys(client, url, state="deleted") == {"removed": "deleted", "gone": "deleted"}


def test_unpublish_cancels_removal_and_draft_delete_is_immediate(client):
    url = f"/api/projects/{make_project(client)['id']}/strings"
    first = create(client, url, "first", public=True)
    second = create(client, url, "second", public=True)
    client.delete(f"{url}/{first}")
    response = client.post(
        f"{url}/batch", json={"action": "unpublish", "string_ids": [first, second]}
    )
    assert response.json()["affected"] == 2
    row = client.get(f"{url}/{first}").json()
    assert row["published_key"] == "first" and not row["pending_delete"]
    assert keys(client, url) == {"first": "draft", "second": "draft"}
    assert client.delete(f"{url}/{first}").status_code == 204
    result = client.post(f"{url}/batch", json={"action": "delete", "filter": {"state": "draft"}})
    assert result.json()["affected"] == 1
    assert keys(client, url) == {}
    assert keys(client, url, state="deleted") == {"first": "deleted", "second": "deleted"}


@pytest.mark.parametrize(
    ("action", "expected_event"),
    [
        ("patch", "string.unpublished"),
        ("unpublish", "string.unpublished"),
        ("discard_delete", "string.restored"),
    ],
)
def test_activity_when_cancelling_a_queued_removal(client, action, expected_event):
    url = f"/api/projects/{make_project(client)['id']}/strings"
    sid = create(client, url, "queued", public=True)
    assert client.patch(f"{url}/{sid}", json={"source_text": "edited"}).status_code == 200
    assert client.delete(f"{url}/{sid}").status_code == 204
    if action == "patch":
        response = client.patch(f"{url}/{sid}", json={"status": "draft"})
    else:
        response = client.post(f"{url}/batch", json={"action": action, "string_ids": [sid]})
    assert response.status_code == 200, response.text
    history = client.get(f"{url}/{sid}/activities").json()["items"]
    assert history[0]["event_type"] == expected_event
    if expected_event == "string.unpublished":
        restore = client.post(f"{url}/{sid}/activities/{history[0]['id']}/restore")
        assert restore.status_code == 400
        # Restore last edit must skip both lifecycle events and find the source edit.
        last_edit = client.post(
            f"{url}/batch", json={"action": "restore_last_history", "string_ids": [sid]}
        )
        assert last_edit.json()["affected"] == 1
        restored = client.get(f"{url}/{sid}").json()
        assert restored["source_text"] == "queued"
        assert restored["state"] == "draft"


def test_existing_queued_draft_keeps_removal_until_resolved(client, session_factory):
    pid = make_project(client)["id"]
    url = f"/api/projects/{pid}/strings"
    sid = create(client, url, "old", public=True)
    with session_factory.begin() as db:
        row = db.get(StringEntry, uuid.UUID(sid))
        row.status = TranslationStatus.draft
        row.pending_delete = True
    assert keys(client, url, state="deleting") == {"old": "deleting"}
    assert preview_publish(client, pid, filt={"state": QUEUE})["counts"]["removal"] == 1
    client.post(f"{url}/batch", json={"action": "discard_delete", "string_ids": [sid]})
    assert keys(client, url) == {"old": "draft"}


@pytest.mark.parametrize(
    ("before", "after", "changed"),
    [
        ("", "   ", False),
        (" \t\n", "", False),
        ("Text", " Text", True),
        ("Text", "Text ", True),
        ("Text", "   ", True),
    ],
)
def test_blank_translation_diffs(client, before, after, changed):
    pid = make_project(client)["id"]
    url = f"/api/projects/{pid}/strings"
    sid = create(client, url, "key", public=True, translation=before)
    row = client.patch(f"{url}/{sid}", json={"translations": {"en": after}}).json()
    assert row["has_unpublished_changes"] is changed
    assert row["state"] == ("changed" if changed else "published")
    assert bool(keys(client, url, state="changed")) is changed
    assert bool(keys(client, url, has_unpublished_changes=True)) is changed
    assert bool(preview_publish(client, pid, [sid])["counts"]["update"]) is changed


@pytest.mark.parametrize(
    "filters",
    [
        {"state": ""},
        {"state": "draft,invalid"},
        {"state": "changed,"},
        {"state": "draft", "status": "draft"},
        {"state": "draft", "deleted": False},
        {"state": "draft", "pending_delete": False},
        {"state": "draft", "never_published": True},
        {"state": "draft", "has_unpublished_changes": False},
    ],
)
def test_reject_invalid_filter_before_resolving_scope(client, filters):
    base = f"/api/projects/{make_project(client)['id']}"
    url = f"{base}/strings"
    sid = create(client, url, "key")
    assert client.get(url, params=filters).status_code == 400
    scope = {"filter": filters, "string_ids": [sid]}
    assert client.post(f"{url}/publish-preview", json=scope).status_code == 400
    assert client.post(f"{url}/batch", json={"action": "delete", **scope}).status_code == 400
    assert client.post(f"{base}/translate/missing", json=filters).status_code == 400
    assert keys(client, url) == {"key": "draft"}
