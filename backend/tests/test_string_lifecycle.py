"""Lifecycle is exclusive and matches what the publication workflow can ship."""

import itertools
import uuid

import pytest
from sqlalchemy import select
from sqlalchemy.dialects import postgresql

from app.ai import TranslatedCell, TranslateItem, _merge_results, _missing_items, as_translated_cell
from app.models import StringEntry, TranslationStatus
from app.services import translate as translate_service
from app.string_lifecycle import StringState, lifecycle_expression, lifecycle_filter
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


@pytest.mark.parametrize("blank", ["\t", "\n", "\u00a0", "\ufeff", "\x1c"])
def test_non_space_whitespace_translation_counts_as_missing(client, blank):
    pid = make_project(client)["id"]
    base = f"/api/projects/{pid}"
    url = f"{base}/strings"
    sid = create(client, url, "blank", public=True, translation=blank)
    assert keys(client, url, missing_locale="en") == {"blank": "published"}
    assert keys(client, url, missing_any=True) == {"blank": "published"}
    assert keys(client, url, complete_locale="en") == {}
    missing = client.post(f"{base}/translate/missing", json={})
    assert missing.status_code == 200, missing.text
    assert missing.json()["total"] == 1
    assert [item["string_id"] for item in missing.json()["items"]] == [sid]
    coverage = client.get(f"{base}/coverage")
    assert coverage.status_code == 200, coverage.text
    en = next(row for row in coverage.json()["locales"] if row["locale"] == "en")
    assert en["translated"] == 0 and en["missing"] == 1
    draft_export = client.get(f"{base}/export", params={"stage": "draft", "locale": "en"})
    assert draft_export.status_code == 200, draft_export.text
    assert draft_export.json()["unassigned"]["en"] == {}


def test_bom_whitespace_parity_across_ai_review_save_and_cli_batch(client, monkeypatch):
    # AI normalization, gap-fill, and merge treat BOM-only output as blank.
    assert as_translated_cell(TranslatedCell("\ufeff", 85)) is None
    assert as_translated_cell("\ufeff") is None
    item = TranslateItem(id="s1", source_text="Hello", locales=("en", "ja"))
    bom_only = {"s1": {"en": TranslatedCell("\ufeff", 85), "ja": TranslatedCell("こんにちは", 90)}}
    missing_items = _missing_items([item], bom_only)
    assert len(missing_items) == 1 and missing_items[0].locales == ("en",)
    merged: dict[str, dict[str, TranslatedCell]] = {}
    _merge_results(merged, bom_only)
    assert set(merged["s1"]) == {"ja"}

    # Proposal building drops BOM cells without emitting orphaned scores.
    proposals = translate_service.proposals_from_results(
        [item], bom_only, {"s1": {"string_id": "s1", "key": "k"}}
    )
    assert proposals == [
        {
            "string_id": "s1",
            "key": "k",
            "source_text": "Hello",
            "translations": {"ja": "こんにちは"},
            "scores": {"ja": 90},
            "issues": {"ja": []},
        }
    ]

    pid = make_project(client, targets=["en", "ja"])["id"]
    base = f"/api/projects/{pid}"
    url = f"{base}/strings"
    sid = create(client, url, "bom-row", public=True, translation="\ufeff")

    # AI translate fills stored BOM cells (overwrite=False) and skips BOM AI outputs.
    monkeypatch.setattr(
        "app.services.translate.translate_batch",
        lambda _src, req_items, on_progress=None: {
            req_items[0].id: {
                "en": TranslatedCell("Hello", 88),
                "ja": TranslatedCell("\ufeff", 77),
            }
        },
    )
    tr = client.post(
        f"{base}/translate",
        json={"scope": "strings", "string_ids": [sid], "locales": ["en", "ja"]},
    )
    assert tr.status_code == 200, tr.text
    assert tr.json()["translated_count"] == 1
    row = client.get(f"{url}/{sid}").json()
    by_locale = {t["locale"]: t["value"] for t in row["translations"]}
    assert by_locale["en"] == "Hello"
    assert by_locale.get("ja", "") == ""

    # Preview batch also drops BOM AI outputs and does not emit orphaned scores.
    preview_batch = client.post(
        f"{base}/translate/preview-batch",
        json={"items": [{"id": "row-1", "source_text": "Hello", "locales": ["en", "ja"]}]},
    )
    assert preview_batch.status_code == 200, preview_batch.text
    assert preview_batch.json()["items"] == [
        {
            "id": "row-1",
            "translations": {"en": "Hello"},
            "scores": {"en": 88},
            "issues": {"en": []},
        }
    ]

    # Reviewed save ignores BOM submissions and overwrites stored BOM without 409 conflict.
    review_sid = create(client, url, "bom-review", public=True, translation="\ufeff")
    save = client.post(
        f"{base}/translate/save",
        json={
            "action": "draft",
            "items": [
                {
                    "string_id": review_sid,
                    "expected_source_text": "bom-review",
                    "translations": {"en": "Reviewed", "ja": "\ufeff"},
                    "scores": {"en": 92, "ja": 70},
                }
            ],
        },
    )
    assert save.status_code == 200, save.text
    assert save.json()["translated_count"] == 1
    saved_row = client.get(f"{url}/{review_sid}").json()
    saved_by_locale = {t["locale"]: t["value"] for t in saved_row["translations"]}
    assert saved_by_locale["en"] == "Reviewed"
    assert saved_by_locale.get("ja", "") == ""

    # CLI push batch counts stored BOM translations as missing.
    imported = client.post(f"{url}/import", json={"strings": {"bom-batch": "Source"}})
    assert imported.status_code == 200, imported.text
    bid = imported.json()["batch_id"]
    batch_before = client.get(f"{base}/cli-push-batches/{bid}").json()
    batch_sid = batch_before["items"][0]["id"]
    client.patch(f"{url}/{batch_sid}", json={"translations": {"en": "\ufeff", "ja": "ソース"}})
    batch_after = client.get(f"{base}/cli-push-batches/{bid}")
    assert batch_after.status_code == 200, batch_after.text
    assert batch_after.json()["missing_count"] == 1


def test_lifecycle_filter_matches_expression_across_all_subsets(client, session_factory):
    pid = make_project(client)["id"]
    url = f"/api/projects/{pid}/strings"
    create(client, url, "draft")
    create(client, url, "published", public=True, translation="Live")
    edited_source = create(client, url, "changed-source", public=True, translation="Live")
    client.patch(f"{url}/{edited_source}", json={"source_text": "updated"})
    edited_translation = create(client, url, "changed-translation", public=True, translation="Live")
    client.patch(f"{url}/{edited_translation}", json={"translations": {"en": "Updated"}})
    unpublished_clean = create(client, url, "unpublished-clean", public=True, translation="Live")
    client.patch(f"{url}/{unpublished_clean}", json={"status": "draft"})
    published_deleted = create(client, url, "published-deleted", public=True, translation="Live")
    client.patch(f"{url}/{published_deleted}", json={"status": "draft"})
    client.delete(f"{url}/{published_deleted}")
    removing = create(client, url, "deleting", public=True)
    client.delete(f"{url}/{removing}")
    gone = create(client, url, "deleted")
    client.delete(f"{url}/{gone}")
    legacy_queued_draft = create(client, url, "legacy-queued-draft", public=True)
    with session_factory.begin() as db:
        row = db.get(StringEntry, uuid.UUID(legacy_queued_draft))
        row.status = TranslationStatus.draft
        row.pending_delete = True

    all_states = list(StringState)
    with session_factory() as db:
        for size in range(len(all_states) + 1):
            for combo in itertools.combinations(all_states, size):
                subset = set(combo)
                via_filter = set(
                    db.scalars(
                        select(StringEntry.id).where(
                            StringEntry.project_id == uuid.UUID(pid),
                            lifecycle_filter(subset),
                        )
                    )
                )
                via_expr = set(
                    db.scalars(
                        select(StringEntry.id).where(
                            StringEntry.project_id == uuid.UUID(pid),
                            lifecycle_expression().in_(subset),
                        )
                    )
                )
                assert via_filter == via_expr, f"Mismatch for {subset}"


def test_lifecycle_filter_avoids_translation_diff_when_unneeded():
    dialect = postgresql.dialect()
    for subset in (
        {StringState.deleted},
        {StringState.draft},
        {StringState.deleting},
        {StringState.draft, StringState.deleting},
        {StringState.published, StringState.changed, StringState.deleting},
        {StringState.draft, StringState.published, StringState.changed, StringState.deleting},
        set(StringState),
    ):
        sql = str(lifecycle_filter(subset).compile(dialect=dialect))
        assert "translations" not in sql, f"Unexpected translations scan for {subset}: {sql}"
        assert "EXISTS" not in sql, f"Unexpected EXISTS for {subset}: {sql}"

    needs_publish = {StringState.draft, StringState.changed, StringState.deleting}
    sql = str(lifecycle_filter(needs_publish).compile(dialect=dialect))
    assert sql.startswith("strings.deleted_at IS NULL AND "), sql
