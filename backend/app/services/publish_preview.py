"""Batch review, working-copy saves, and checked publication."""

from __future__ import annotations

import hashlib
import json
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass, field
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.activity import attach_batch
from app.models import (
    Activity,
    BatchKind,
    Project,
    StringEntry,
    Translation,
)
from app.schemas import (
    BatchResult,
    CliPushBatchOut,
    CliPushPublishRequest,
    PublishPreviewCountsOut,
    PublishPreviewEntriesOut,
    PublishPreviewKind,
    PublishPreviewOrder,
    PublishPreviewRequest,
    StringOut,
)
from app.services.strings import (
    PUBLISH_FINGERPRINT_MISMATCH,
    _fingerprint_row_dict,
    _uuid_any,
    apply_translation_values,
    classify_publish_kind,
    fingerprints_match,
    guard_published_keys,
    is_publishable_entry,
    load_string_entries,
    lock_publication,
    lock_strings,
    promote_string,
    resolve_string_ids,
    serialize_string,
    validate_locales,
)

_SCAN_CHUNK_SIZE = 2000
_FINGERPRINT_SPOOL_BYTES = 4 * 1024 * 1024
_KIND_RANK: dict[str, int] = {"new": 0, "update": 1, "removal": 2, "noop": 3}


@dataclass
class PublishReviewScan:
    items: list[StringOut]
    fingerprint: str
    total: int
    active_total: int
    counts: PublishPreviewCountsOut
    page: int = 1
    missing_count: int = 0
    review_locales: list[str] = field(default_factory=list)
    publishable_ids: list[UUID] = field(default_factory=list)
    active_source_by_id: dict[UUID, str] = field(default_factory=dict)


def scan_publish_review(
    db: Session,
    project: Project,
    ids: Sequence[UUID],
    *,
    include_unchanged: bool,
    active_only: bool,
    kind: PublishPreviewKind | None = None,
    order: PublishPreviewOrder = "key",
    page: int = 1,
    page_size: int = 50,
    load_page: bool = True,
    collect_batch_meta: bool = False,
    collect_publishable_ids: bool = False,
    collect_write_meta: bool = False,
) -> PublishReviewScan:
    # Sort by str(uid) before chunking so the streamed SHA-256 matches compute_publish_fingerprint's global row order.
    unique_ids = sorted(set(ids), key=str)
    counts = {"new": 0, "update": 0, "removal": 0, "noop": 0}
    ordered_keys: list[tuple[int, str, str, UUID]] = []
    fp_ids: list[str] = []
    publishable_ids: list[UUID] = []
    active_source_by_id: dict[UUID, str] = {}
    active_total = 0
    missing_count = 0
    target_locales = [
        locale
        for locale in dict.fromkeys(project.target_languages or [])
        if locale != project.base_language
    ]
    target_locale_set = set(target_locales)
    extra_locales: set[str] = set()

    with tempfile.SpooledTemporaryFile(max_size=_FINGERPRINT_SPOOL_BYTES, mode="w+b") as rows_buf:
        for offset in range(0, len(unique_ids), _SCAN_CHUNK_SIZE):
            chunk_ids = unique_ids[offset : offset + _SCAN_CHUNK_SIZE]
            stmt = select(
                StringEntry.id,
                StringEntry.key,
                StringEntry.module_id,
                StringEntry.source_text,
                StringEntry.pending_delete,
                StringEntry.status,
                StringEntry.deleted_at,
                StringEntry.published_key,
                StringEntry.published_module_id,
                StringEntry.published_source_text,
            ).where(
                StringEntry.project_id == project.id,
                _uuid_any(StringEntry.id, chunk_ids, "scan_ids"),
            )
            if active_only:
                stmt = stmt.where(
                    StringEntry.deleted_at.is_(None),
                    StringEntry.pending_delete.is_(False),
                )
            rows = db.execute(stmt).all()
            if not rows:
                continue

            found_ids = [row.id for row in rows]
            trans_rows = db.execute(
                select(
                    Translation.string_id,
                    Translation.locale,
                    Translation.value,
                    Translation.published_value,
                ).where(_uuid_any(Translation.string_id, found_ids, "scan_trans_ids"))
            ).all()
            translations_by_id: dict[UUID, list[tuple[str, str | None, str | None]]] = {}
            for tr in trans_rows:
                translations_by_id.setdefault(tr.string_id, []).append(
                    (tr.locale, tr.value, tr.published_value)
                )

            rows.sort(key=lambda r: str(r.id))
            for row in rows:
                active_total += 1
                translations = sorted(translations_by_id.get(row.id, []), key=lambda item: item[0])
                row_kind = classify_publish_kind(
                    deleted_at=row.deleted_at,
                    pending_delete=bool(row.pending_delete),
                    published_key=row.published_key,
                    status=row.status,
                    key=row.key,
                    module_id=row.module_id,
                    source_text=row.source_text,
                    published_module_id=row.published_module_id,
                    published_source_text=row.published_source_text,
                    translations=translations,
                )
                counts[row_kind] += 1

                if collect_publishable_ids and row_kind != "noop":
                    publishable_ids.append(row.id)
                if collect_write_meta:
                    active_source_by_id[row.id] = row.source_text

                if collect_batch_meta:
                    non_empty_targets = 0
                    for locale, value, _ in translations:
                        if locale not in target_locale_set:
                            extra_locales.add(locale)
                        if locale in target_locale_set and (value or "").strip():
                            non_empty_targets += 1
                    missing_count += len(target_locales) - non_empty_targets

                if include_unchanged or row_kind != "noop":
                    if fp_ids:
                        rows_buf.write(b",")
                    fp_ids.append(str(row.id))
                    row_dict = _fingerprint_row_dict(
                        entry_id=row.id,
                        key=row.key,
                        module_id=row.module_id,
                        source_text=row.source_text,
                        pending_delete=bool(row.pending_delete),
                        status=row.status,
                        published_key=row.published_key,
                        published_module_id=row.published_module_id,
                        published_source_text=row.published_source_text,
                        translations=translations,
                    )
                    rows_buf.write(
                        json.dumps(
                            row_dict, ensure_ascii=False, separators=(",", ":"), sort_keys=True
                        ).encode("utf-8")
                    )

                if load_page and (kind is None or row_kind == kind):
                    rank = _KIND_RANK[row_kind] if order == "kind" else 0
                    ordered_keys.append((rank, row.key, str(row.id), row.id))

        hasher = hashlib.sha256()
        hasher.update(b'{"ids":')
        hasher.update(json.dumps(fp_ids, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
        hasher.update(b',"rows":[')
        rows_buf.seek(0)
        while chunk := rows_buf.read(65536):
            hasher.update(chunk)
        hasher.update(b"]}")
        fingerprint = hasher.hexdigest()

    items: list[StringOut] = []
    total = active_total
    effective_page = page
    if load_page:
        ordered_keys.sort(key=lambda item: (item[0], item[1], item[2]))
        total = len(ordered_keys)
        max_page = max(1, (total + page_size - 1) // page_size) if total else 1
        effective_page = min(page, max_page)
        start = (effective_page - 1) * page_size
        page_ids = [uid for _, _, _, uid in ordered_keys[start : start + page_size]]
        page_order = {uid: idx for idx, uid in enumerate(page_ids)}
        page_entries = load_string_entries(db, project.id, page_ids)
        page_entries.sort(key=lambda entry: page_order.get(entry.id, 0))
        items = [serialize_string(entry) for entry in page_entries]

    review_locales = [*target_locales, *sorted(extra_locales)]
    return PublishReviewScan(
        items=items,
        fingerprint=fingerprint,
        total=total,
        active_total=active_total,
        counts=PublishPreviewCountsOut(**counts),
        page=effective_page,
        missing_count=missing_count,
        review_locales=review_locales,
        publishable_ids=publishable_ids,
        active_source_by_id=active_source_by_id,
    )


def list_publish_preview_entries(
    db: Session,
    project: Project,
    payload: PublishPreviewRequest,
) -> PublishPreviewEntriesOut:
    ids = resolve_string_ids(db, project, payload.string_ids, payload.filter)
    scan = scan_publish_review(
        db,
        project,
        ids,
        include_unchanged=False,
        active_only=False,
        kind=payload.kind,
        order=payload.order,
        page=payload.page,
        page_size=payload.page_size,
        collect_batch_meta=False,
    )
    return PublishPreviewEntriesOut(
        items=scan.items,
        fingerprint=scan.fingerprint,
        total=scan.total,
        page=scan.page,
        page_size=payload.page_size,
        counts=scan.counts,
    )


def _cli_push_activities(db: Session, project: Project, batch_id: UUID, *columns):
    # Columns only: full rows carry before/after JSON for every change.
    return db.query(*columns).filter(
        Activity.project_id == project.id,
        Activity.batch_id == batch_id,
        Activity.batch_kind == BatchKind.cli_push,
    )


def cli_push_batch(
    db: Session,
    project: Project,
    batch_id: UUID,
    *,
    page: int = 1,
    page_size: int = 200,
) -> CliPushBatchOut:
    activities = (
        _cli_push_activities(
            db,
            project,
            batch_id,
            Activity.string_id,
            Activity.event_type,
            Activity.actor_label,
            Activity.created_at,
        )
        .order_by(Activity.created_at, Activity.id)
        .all()
    )
    if not activities:
        raise HTTPException(404, detail="CLI push batch not found")
    members = {item.string_id for item in activities if item.string_id is not None}
    created = {item.string_id for item in activities if item.event_type == "string.created"}
    scan = scan_publish_review(
        db,
        project,
        list(members),
        include_unchanged=True,
        active_only=True,
        page=page,
        page_size=page_size,
        collect_batch_meta=True,
    )
    return CliPushBatchOut(
        items=scan.items,
        fingerprint=scan.fingerprint,
        total=scan.total,
        page=scan.page,
        page_size=page_size,
        counts=scan.counts,
        batch_id=batch_id,
        actor_label=activities[0].actor_label,
        created_at=activities[0].created_at,
        created_count=len(created),
        updated_count=len(members - created),
        excluded_count=len(members) - scan.active_total,
        missing_count=scan.missing_count,
        review_locales=scan.review_locales,
    )


def save_cli_push_batch(
    db: Session, project: Project, batch_id: UUID, payload: CliPushPublishRequest, *, publish: bool
) -> BatchResult:
    from app.services.write_transactions import run_write

    def write() -> BatchResult:
        lock_publication(db, project.id)
        db.refresh(project, with_for_update={"read": True})
        activities = (
            _cli_push_activities(db, project, batch_id, Activity.string_id).distinct().all()
        )
        if not activities:
            raise HTTPException(404, detail="CLI push batch not found")
        ids = sorted({row[0] for row in activities if row[0] is not None})
        lock_strings(db, project.id, ids)
        scan = scan_publish_review(
            db,
            project,
            ids,
            include_unchanged=True,
            active_only=True,
            load_page=False,
            collect_publishable_ids=publish,
            collect_write_meta=True,
        )
        # Validate provenance even for an empty batch; never accept a generic import id.
        if not fingerprints_match(scan.fingerprint, payload.fingerprint):
            raise HTTPException(409, detail={"code": PUBLISH_FINGERPRINT_MISMATCH})
        payload_by_id = {}
        for item in payload.items:
            expected = scan.active_source_by_id.get(item.string_id)
            if expected is None or item.string_id in payload_by_id:
                raise HTTPException(
                    400, detail="Translations must belong to this active CLI push batch"
                )
            payload_by_id[item.string_id] = item
            if expected != item.expected_source_text:
                raise HTTPException(409, detail={"code": PUBLISH_FINGERPRINT_MISMATCH})
            validate_locales(project, item.translations)

        publication_id = uuid4()
        attach_batch(db, publication_id, "batch")
        if not publish:
            db.info["activity"]["intent"] = "save_draft"

        touch_ids = sorted(
            (set(scan.publishable_ids) | set(payload_by_id)) if publish else set(payload_by_id),
            key=str,
        )
        published_count = 0
        for offset in range(0, len(touch_ids), _SCAN_CHUNK_SIZE):
            chunk_ids = touch_ids[offset : offset + _SCAN_CHUNK_SIZE]
            chunk_entries = load_string_entries(db, project.id, chunk_ids, refresh=True)
            chunk_entries.sort(key=lambda entry: (entry.key, str(entry.id)))
            for entry in chunk_entries:
                item = payload_by_id.get(entry.id)
                if item is not None:
                    apply_translation_values(db, entry, item.translations, item.scores)
                if publish and is_publishable_entry(entry):
                    promote_string(entry)
                    published_count += 1
            db.flush()
            for entry in chunk_entries:
                for tr in entry.translations or []:
                    db.expire(tr)
                db.expire(entry)

        if publish and published_count:
            guard_published_keys(db, project)
        return BatchResult(
            affected=published_count if publish else len(payload.items), batch_id=publication_id
        )

    return run_write(
        db, project.id, "publish_cli_push_batch" if publish else "save_cli_push_batch", write
    )
