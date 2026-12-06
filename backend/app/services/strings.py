"""String lookup, listing, CRUD, locale checks, and batch mutations."""

from __future__ import annotations

import hashlib
import hmac
import json
import uuid
from collections.abc import Collection, Sequence
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException
from fastapi.encoders import jsonable_encoder
from sqlalchemy import (
    String,
    any_,
    asc,
    bindparam,
    desc,
    distinct,
    exists,
    false,
    func,
    nulls_first,
    nulls_last,
    or_,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Session, joinedload, selectinload

from app.helpers import require_locale_code
from app.models import Activity, Module, Project, StringEntry, Tag, Translation, TranslationStatus
from app.schemas import (
    BatchRequest,
    BatchResult,
    LocaleCoverageOut,
    ProjectCoverageOut,
    StringCreate,
    StringExpected,
    StringListOut,
    StringOut,
    StringSelectionEntry,
    StringSelectionRequest,
    StringUpdate,
    TagOut,
    TranslationOut,
    TranslationUpdate,
)
from app.services.catalog import owned_module, require_module_in_project
from app.services.key_policy import key_owner

PUBLISH_FINGERPRINT_MISMATCH = "publish_fingerprint_mismatch"
PUBLISH_FINGERPRINT_REQUIRED = "publish_fingerprint_required"
PUBLISHED_KEY_CONFLICT = "published_key_conflict"
# Distinct from the import lock so a publication waits instead of failing busy.
# Canonical string write lock hierarchy: lock_publication -> projects FOR SHARE -> lock_strings.
_PUBLISH_LOCK_NAMESPACE = 0x584C5042
_PUBLICATION_BATCH_ACTIONS = frozenset(
    {"publish", "unpublish", "delete", "discard_delete", "discard_changes", "restore"}
)

STRING_LIST_SORT_FIELDS = frozenset(
    {
        "key",
        "source_text",
        "status",
        "updated_at",
        "updated_by_label",
        "created_at",
        "created_by_label",
    }
)
STRING_LIST_SORT_ORDERS = frozenset({"asc", "desc"})
_NULLABLE_LABEL_SORT_FIELDS = frozenset({"updated_by_label", "created_by_label"})


def resolve_string_list_sort(
    sort: str | None,
    order: str | None,
) -> tuple[str, str]:
    if sort is not None and sort not in STRING_LIST_SORT_FIELDS:
        raise HTTPException(status_code=400, detail=f"Invalid sort field '{sort}'")
    if order is not None and order not in STRING_LIST_SORT_ORDERS:
        raise HTTPException(status_code=400, detail=f"Invalid order '{order}'")
    field = sort if sort is not None else "key"
    direction = order if order is not None else "asc"
    return field, direction


def string_list_order_clauses(field: str, direction: str):
    columns = {
        "key": StringEntry.key,
        "source_text": StringEntry.source_text,
        "status": StringEntry.status,
        "updated_at": StringEntry.updated_at,
        "updated_by_label": StringEntry.updated_by_label,
        "created_at": StringEntry.created_at,
        "created_by_label": StringEntry.created_by_label,
    }
    column = columns[field]
    if direction == "asc":
        primary = asc(column)
        if field in _NULLABLE_LABEL_SORT_FIELDS:
            primary = nulls_last(primary)
    else:
        primary = desc(column)
        if field in _NULLABLE_LABEL_SORT_FIELDS:
            primary = nulls_first(primary)
    return primary, StringEntry.id.asc()


def mark_deleted(entry: StringEntry) -> None:
    entry.deleted_at = datetime.now(UTC)
    entry.pending_delete = False


def restore_string(entry: StringEntry) -> bool:
    """Revive tombstones as drafts, or cancel a pending removal."""
    changed = False
    if entry.deleted_at is not None:
        entry.deleted_at = None
        entry.status = TranslationStatus.draft
        changed = True
    if entry.pending_delete:
        entry.pending_delete = False
        changed = True
    return changed


def queue_or_soft_delete(entry: StringEntry) -> bool:
    """Hide a never-published string, or queue removal of a published one."""
    if entry.deleted_at is not None:
        return False
    if entry.published_key is not None:
        if entry.pending_delete:
            return False
        entry.pending_delete = True
        return True
    mark_deleted(entry)
    return True


def classify_publish_kind(
    *,
    deleted_at,
    pending_delete: bool,
    published_key: str | None,
    status: TranslationStatus | str,
    key: str,
    module_id: uuid.UUID | None,
    source_text: str | None,
    published_module_id: uuid.UUID | None,
    published_source_text: str | None,
    translations: Sequence[tuple[str, str | None, str | None]],
) -> str:
    """Single source of truth for publish preview buckets and publishability."""
    if deleted_at is not None:
        return "noop"
    if pending_delete:
        return "removal"
    if published_key is None:
        return "new"
    if (
        key != published_key
        or module_id != published_module_id
        or source_text != published_source_text
        or any(
            (value or "") != (published_value if published_value is not None else "")
            for _, value, published_value in translations
        )
    ):
        return "update"
    if _status_value(status) != TranslationStatus.public.value:
        return "new"
    return "noop"


def _entry_publish_kind(
    entry: StringEntry | StringOut, *, include_translations: bool = True
) -> str:
    translations = entry.translations if include_translations else None
    return classify_publish_kind(
        deleted_at=entry.deleted_at,
        pending_delete=bool(entry.pending_delete),
        published_key=entry.published_key,
        status=entry.status,
        key=entry.key,
        module_id=entry.module_id,
        source_text=entry.source_text,
        published_module_id=entry.published_module_id,
        published_source_text=entry.published_source_text,
        translations=[
            (t.locale, t.value, t.published_value) for t in (translations or [])
        ],
    )


def has_unpublished_changes(entry: StringEntry | StringOut) -> bool:
    return _entry_publish_kind(entry) in ("update", "removal")


def is_publishable_entry(
    entry: StringEntry | StringOut, *, include_translations: bool = True
) -> bool:
    """True when batch publish would change public for this row."""
    return _entry_publish_kind(entry, include_translations=include_translations) != "noop"


def _status_value(status: TranslationStatus | str) -> str:
    return status.value if isinstance(status, TranslationStatus) else str(status)


def _uuid_any(column, values: Collection[uuid.UUID], name: str):
    return column == any_(bindparam(name, list(values), type_=ARRAY(column.type), unique=True))


def _fingerprint_row_dict(
    *,
    entry_id: uuid.UUID,
    key: str,
    module_id: uuid.UUID | None,
    source_text: str | None,
    pending_delete: bool,
    status: TranslationStatus | str,
    published_key: str | None,
    published_module_id: uuid.UUID | None,
    published_source_text: str | None,
    translations: Sequence[tuple[str, str | None, str | None]],
) -> dict[str, object]:
    return {
        "id": str(entry_id),
        "key": key,
        "module_id": str(module_id) if module_id else None,
        "source_text": source_text or "",
        "pending_delete": bool(pending_delete),
        "status": _status_value(status),
        "published_key": published_key,
        "published_module_id": str(published_module_id) if published_module_id else None,
        "published_source_text": published_source_text,
        "translations": [
            {
                "locale": locale,
                "value": value or "",
                "published_value": published_value,
            }
            for locale, value, published_value in translations
        ],
    }


def compute_publish_fingerprint(
    entries: Sequence[StringEntry], *, include_unchanged: bool = False
) -> str:
    """Hash reviewed content; ordinary publication omits unchanged strings."""
    reviewed = sorted(
        (entry for entry in entries if include_unchanged or is_publishable_entry(entry)),
        key=lambda entry: str(entry.id),
    )
    hasher = hashlib.sha256()
    hasher.update(b'{"ids":')
    hasher.update(_review_json_bytes([str(entry.id) for entry in reviewed]))
    hasher.update(b',"rows":[')
    for index, entry in enumerate(reviewed):
        if index:
            hasher.update(b",")
        translations = sorted(entry.translations or [], key=lambda item: item.locale)
        row = _fingerprint_row_dict(
            entry_id=entry.id,
            key=entry.key,
            module_id=entry.module_id,
            source_text=entry.source_text,
            pending_delete=bool(entry.pending_delete),
            status=entry.status,
            published_key=entry.published_key,
            published_module_id=entry.published_module_id,
            published_source_text=entry.published_source_text,
            translations=[(t.locale, t.value, t.published_value) for t in translations],
        )
        hasher.update(_review_json_bytes(row))
    hasher.update(b"]}")
    return hasher.hexdigest()


def _review_json_bytes(payload: object) -> bytes:
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode(
        "utf-8"
    )


def hash_review(payload: object) -> str:
    """Stable SHA-256 of a JSON-able review payload; every review fingerprint uses this."""
    return hashlib.sha256(_review_json_bytes(payload)).hexdigest()


def review_settings(project: Project) -> list[object]:
    """Project settings that change what a review means; part of every review fingerprint."""
    return [
        project.base_language,
        sorted(project.target_languages),
        project.layout.value,
        project.allow_duplicate_keys,
    ]


def with_target_cells(project: Project, entry: StringOut) -> dict[str, TranslationOut]:
    """``entry``'s translations by locale, plus an empty cell for each missing target.

    Missing configured locales export empty; this only materializes them in the DTO.
    """
    by_locale = {item.locale: item for item in entry.translations}
    for locale in project.target_languages:
        if locale != project.base_language and locale not in by_locale:
            by_locale[locale] = TranslationOut(locale=locale, value="")
    return by_locale


def fingerprints_match(expected: str, provided: str) -> bool:
    return hmac.compare_digest(expected, provided)


def unpublished_changes_clause():
    translation_diff = exists(
        select(Translation.id).where(
            Translation.string_id == StringEntry.id,
            func.coalesce(Translation.value, "")
            != func.coalesce(Translation.published_value, ""),
        )
    )
    return or_(
        StringEntry.pending_delete.is_(True),
        (StringEntry.published_key.isnot(None))
        & StringEntry.deleted_at.is_(None)
        & or_(
            StringEntry.key != StringEntry.published_key,
            StringEntry.source_text != StringEntry.published_source_text,
            StringEntry.module_id.is_distinct_from(StringEntry.published_module_id),
            translation_diff,
        ),
    )


def promote_string(entry: StringEntry) -> None:
    """Copy working copy → published snapshot and mark the string public."""
    entry.published_key = entry.key
    entry.published_module_id = entry.module_id
    entry.published_source_text = entry.source_text
    entry.published_at = datetime.now(UTC)
    entry.status = TranslationStatus.public
    entry.pending_delete = False
    for translation in entry.translations or []:
        translation.published_value = translation.value or ""


def published_key_conflict(key: str) -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={
            "code": PUBLISHED_KEY_CONFLICT,
            "message": (
                f"Key '{key}' is already in the public export. "
                "Rename it, or publish the other string's removal, before publishing."
            ),
            "key": key,
        },
    )


def _modular_layout(project: Project) -> bool:
    layout = project.layout
    return (layout.value if hasattr(layout, "value") else str(layout)) == "modular"


def published_export_identity(
    key: str | None,
    slug: str | None,
    *,
    modular: bool,
    assigned: bool,
) -> tuple[str | None, str | None]:
    """(module bucket, key) for one public row.

    ``key`` is already normalized: an empty published key uses the live key.
    Unassigned and deleted modules share one bucket. Flat projects ignore the module.
    """
    if not modular or not assigned:
        slug = None
    return (slug, key)


def load_public_export_identities(
    db: Session,
    project: Project,
    key_owner_ids: Collection[uuid.UUID] | None = None,
) -> list[tuple[uuid.UUID, str | None, str | None]]:
    """Public rows as (string id, module bucket, normalized key).

    ``key_owner_ids`` limits the scan to normalized keys of those strings.
    """
    modular = _modular_layout(project)
    published_key = func.coalesce(func.nullif(StringEntry.published_key, ""), StringEntry.key)
    stmt = (
        select(
            StringEntry.id,
            published_key,
            StringEntry.published_module_id,
            Module.slug,
        )
        .outerjoin(
            Module,
            (Module.id == StringEntry.published_module_id) & (Module.project_id == project.id),
        )
        .where(
            StringEntry.project_id == project.id,
            StringEntry.deleted_at.is_(None),
            StringEntry.status == TranslationStatus.public,
        )
    )
    if key_owner_ids is not None:
        if not key_owner_ids:
            return []
        owner_keys = [
            key
            for key in db.execute(
                select(published_key).where(_uuid_any(StringEntry.id, key_owner_ids, "key_owner_ids"))
            ).scalars()
            if key
        ]
        if not owner_keys:
            return []
        stmt = stmt.where(
            published_key == any_(bindparam("owner_keys", owner_keys, type_=ARRAY(String), unique=True))
        )
    return [
        (
            string_id,
            *published_export_identity(
                key, slug, modular=modular, assigned=module_id is not None
            ),
        )
        for string_id, key, module_id, slug in db.execute(stmt).all()
    ]


def lock_publication(db: Session, project_id: uuid.UUID) -> None:
    """Hold this project's publication lock until the transaction ends.

    Call this before flushing published rows. A second call in the same
    transaction returns immediately.
    """
    db.execute(
        text("SELECT pg_advisory_xact_lock(:namespace, hashtext(:project_uuid))"),
        {"namespace": _PUBLISH_LOCK_NAMESPACE, "project_uuid": str(project_id)},
    )


def guard_published_keys(
    db: Session,
    project: Project,
    overlay: dict[uuid.UUID, tuple[str, str | None]] | None = None,
) -> None:
    """Reject a publication that would make this project's public export ambiguous.

    ``overlay`` replaces rows not yet written: ``(published key, module slug or None)``.
    Callers that have already flushed the final public rows omit it. The advisory
    lock is held until commit so a concurrent publication cannot pass the same check.
    """
    lock_publication(db, project.id)
    modular = _modular_layout(project)
    rows = load_public_export_identities(db, project)
    replacements = overlay or {}
    seen: dict[tuple[str | None, str | None], uuid.UUID] = {}

    def claim(string_id: uuid.UUID, bucket: str | None, key: str | None) -> None:
        identity = (bucket, key)
        previous = seen.get(identity)
        if previous is not None and previous != string_id:
            raise published_key_conflict(key)
        seen[identity] = string_id

    for string_id, bucket, key in rows:
        if string_id in replacements:
            continue
        claim(string_id, bucket, key)
    for string_id, (key, slug) in replacements.items():
        bucket, key = published_export_identity(key, slug, modular=modular, assigned=True)
        claim(string_id, bucket, key)


def unpublish_string(entry: StringEntry) -> None:
    entry.status = TranslationStatus.draft


def discard_working_changes(entry: StringEntry) -> bool:
    """Reset working copy to the last published snapshot. Returns True if anything changed."""
    if entry.published_key is None:
        return False
    changed = False
    if entry.key != entry.published_key:
        entry.key = entry.published_key
        changed = True
    if entry.module_id != entry.published_module_id:
        entry.module_id = entry.published_module_id
        changed = True
    if entry.published_source_text is not None and entry.source_text != entry.published_source_text:
        entry.source_text = entry.published_source_text
        changed = True
    for translation in entry.translations or []:
        published = translation.published_value if translation.published_value is not None else ""
        if (translation.value or "") != published:
            translation.value = published
            translation.confidence = None
            changed = True
    if entry.pending_delete:
        entry.pending_delete = False
        changed = True
    return changed


def _actor_type_value(actor_type) -> str | None:
    if actor_type is None:
        return None
    return actor_type.value if hasattr(actor_type, "value") else str(actor_type)


def _visible_module_ref(
    entry: StringEntry,
    module_id: uuid.UUID | None,
    module: Module | None,
) -> tuple[uuid.UUID | None, str | None]:
    """Drop a module that belongs to another project so its slug cannot leak."""
    owned = owned_module(entry.project_id, module)
    if module is not None and owned is None:
        return None, None
    return module_id, owned.slug if owned else None


def serialize_string(entry: StringEntry) -> StringOut:
    module_id, module_slug = _visible_module_ref(entry, entry.module_id, entry.module)
    published_module_id, published_module_slug = _visible_module_ref(
        entry, entry.published_module_id, entry.published_module
    )
    return StringOut(
        id=entry.id,
        key=entry.key,
        source_text=entry.source_text,
        description=entry.description,
        status=entry.status,
        pending_delete=bool(entry.pending_delete),
        deleted_at=entry.deleted_at,
        has_unpublished_changes=has_unpublished_changes(entry),
        published_at=entry.published_at,
        published_key=entry.published_key,
        published_source_text=entry.published_source_text,
        published_module_id=published_module_id,
        published_module_slug=published_module_slug,
        module_id=module_id,
        module_slug=module_slug,
        tags=[
            TagOut(id=t.id, name=t.name, color=t.color, string_count=0)
            for t in sorted(entry.tags or [], key=lambda tag: (tag.name, str(tag.id)))
        ],
        created_at=entry.created_at,
        created_by_type=_actor_type_value(entry.created_by_type),
        created_by_label=entry.created_by_label,
        updated_at=entry.updated_at,
        updated_by_type=_actor_type_value(entry.updated_by_type),
        updated_by_label=entry.updated_by_label,
        translations=[
            TranslationOut(
                id=t.id,
                locale=t.locale,
                value=t.value,
                published_value=t.published_value,
                confidence=t.confidence,
                updated_at=t.updated_at,
            )
            for t in sorted(entry.translations or [], key=lambda item: item.locale)
        ],
    )


def ensure_translation_rows(db: Session, entry: StringEntry, project: Project) -> None:
    existing = {t.locale for t in entry.translations}
    for locale in project.target_languages:
        if locale == project.base_language:
            continue
        locale = require_locale_code(locale)
        if locale not in existing:
            translation = Translation(
                string_id=entry.id,
                locale=locale,
                value="",
            )
            db.add(translation)
            entry.translations.append(translation)


def apply_translation_values(
    db: Session,
    entry: StringEntry,
    translations: dict[str, str],
    scores: dict[str, int | None] | None = None,
) -> None:
    """Upsert locale values on an entry. Caller must validate locales.

    Pass scores from an AI write. Any other value change clears the stored score.
    """
    scored = scores or {}
    by_locale = {t.locale: t for t in entry.translations}
    for locale, value in translations.items():
        locale = require_locale_code(locale)
        existing = by_locale.get(locale)
        has_score = locale in scored
        score = scored[locale] if has_score else None
        if existing is None:
            translation = Translation(
                string_id=entry.id,
                locale=locale,
                value=value,
                confidence=score if has_score else None,
            )
            db.add(translation)
            entry.translations.append(translation)
        else:
            value_changed = existing.value != value
            existing.value = value
            if has_score:
                existing.confidence = score
            elif value_changed:
                existing.confidence = None


def _batch_member_ids(db: Session, project_id: uuid.UUID, batch_id: uuid.UUID):
    """Distinct string ids touched by activities in this project batch.

    Equality on (project_id, batch_id) matches ix_activities_project_batch_id.
    """
    return (
        db.query(Activity.string_id)
        .filter(
            Activity.project_id == project_id,
            Activity.batch_id == batch_id,
            Activity.string_id.isnot(None),
        )
        .distinct()
    )


def _translation_has_value():
    """Keep missing, complete, and confidence filters on the same definition."""
    return func.trim(Translation.value) != ""


def _translated_string_ids(db: Session, locale: str):
    return db.query(Translation.string_id).filter(
        Translation.locale == locale,
        _translation_has_value(),
    )


def _missing_locales_clause(db: Session, locales: Sequence[str]):
    missing = [
        ~StringEntry.id.in_(_translated_string_ids(db, locale))
        for locale in dict.fromkeys(locales)
    ]
    return or_(*missing) if missing else false()


def _normalize_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


def _validate_string_time_filters(
    *,
    since: datetime | None,
    until: datetime | None,
    updated_within_days: int | None,
) -> tuple[datetime | None, datetime | None]:
    if updated_within_days is not None and (since is not None or until is not None):
        raise HTTPException(
            status_code=400,
            detail="Conflicting filters: updated_within_days cannot be combined with since/until",
        )
    norm_since = _normalize_utc(since) if since is not None else None
    norm_until = _normalize_utc(until) if until is not None else None
    if norm_since is not None and norm_until is not None and norm_since > norm_until:
        raise HTTPException(
            status_code=400,
            detail="since must be before or equal to until",
        )
    return norm_since, norm_until


def _validate_string_filters(
    *,
    module_id: uuid.UUID | None,
    unassigned_module: bool | None,
    tag_id: uuid.UUID | None,
    untagged: bool | None,
    missing_locale: str | None,
    missing_locales: Sequence[str] | None,
    missing_any_locales: Sequence[str] | None,
    complete_locale: str | None,
) -> None:
    if module_id is not None and unassigned_module is True:
        raise HTTPException(
            status_code=400,
            detail="Conflicting filters: module/module_id and unassigned_module=true",
        )
    if tag_id is not None and untagged is True:
        raise HTTPException(
            status_code=400,
            detail="Conflicting filters: tag/tag_id and untagged=true",
        )
    if complete_locale:
        for name, locales in (
            ("missing_locale", [missing_locale] if missing_locale else []),
            ("missing_locales", missing_locales),
            ("missing_any", missing_any_locales),
        ):
            if locales and set(locales) == {complete_locale}:
                raise HTTPException(
                    status_code=400,
                    detail=f"Conflicting filters: {name} and complete_locale={complete_locale}",
                )


def string_query(
    db: Session,
    project_id: uuid.UUID,
    *,
    module_id: uuid.UUID | None = None,
    unassigned_module: bool | None = None,
    tag_id: uuid.UUID | None = None,
    untagged: bool | None = None,
    q: str | None = None,
    missing_locale: str | None = None,
    missing_locales: Sequence[str] | None = None,
    missing_any_locales: Sequence[str] | None = None,
    complete_locale: str | None = None,
    status: TranslationStatus | None = None,
    pending_delete: bool | None = None,
    never_published: bool | None = None,
    has_unpublished_changes: bool | None = None,
    deleted: bool | None = None,
    max_confidence: int | None = None,
    batch_id: uuid.UUID | None = None,
    updated_within_days: int | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    eager: bool = True,
):
    norm_since, norm_until = _validate_string_time_filters(
        since=since,
        until=until,
        updated_within_days=updated_within_days,
    )
    # Validate conflicting filters before resolving batch membership.
    _validate_string_filters(
        module_id=module_id,
        unassigned_module=unassigned_module,
        tag_id=tag_id,
        untagged=untagged,
        missing_locale=missing_locale,
        missing_locales=missing_locales,
        missing_any_locales=missing_any_locales,
        complete_locale=complete_locale,
    )
    query = db.query(StringEntry).filter(StringEntry.project_id == project_id)
    if eager:
        query = query.options(
            selectinload(StringEntry.translations),
            selectinload(StringEntry.tags),
            joinedload(StringEntry.module),
            joinedload(StringEntry.published_module),
        )
    # Default catalog is live-only. A batch review includes tombstones unless
    # the caller explicitly sets deleted.
    if deleted is True:
        query = query.filter(StringEntry.deleted_at.isnot(None))
    elif deleted is False or batch_id is None:
        query = query.filter(StringEntry.deleted_at.is_(None))
    if module_id is not None:
        query = query.filter(StringEntry.module_id == module_id)
    if unassigned_module is True:
        query = query.filter(StringEntry.module_id.is_(None))
    if tag_id is not None:
        query = query.join(StringEntry.tags).filter(Tag.id == tag_id)
    if untagged is True:
        query = query.filter(~StringEntry.tags.any())
    if q:
        like = f"%{q}%"
        query = query.filter(
            or_(
                StringEntry.key.ilike(like),
                StringEntry.source_text.ilike(like),
                StringEntry.description.ilike(like),
            )
        )
    if missing_locale:
        query = query.filter(~StringEntry.id.in_(_translated_string_ids(db, missing_locale)))
    if missing_locales:
        query = query.filter(_missing_locales_clause(db, missing_locales))
    if missing_any_locales is not None:
        query = query.filter(_missing_locales_clause(db, missing_any_locales))
    if complete_locale:
        query = query.filter(StringEntry.id.in_(_translated_string_ids(db, complete_locale)))
    if status is not None:
        query = query.filter(StringEntry.status == status)
    if pending_delete is not None:
        query = query.filter(StringEntry.pending_delete.is_(pending_delete))
    if never_published is True:
        query = query.filter(StringEntry.published_at.is_(None))
    if has_unpublished_changes is not None:
        clause = unpublished_changes_clause()
        query = query.filter(clause if has_unpublished_changes else ~clause)
    if max_confidence is not None:
        scored = (
            db.query(Translation.string_id)
            .filter(
                Translation.confidence.isnot(None),
                Translation.confidence <= max_confidence,
                _translation_has_value(),
            )
            .subquery()
        )
        query = query.filter(StringEntry.id.in_(db.query(scored.c.string_id)))
    if updated_within_days is not None:
        cutoff = datetime.now(UTC) - timedelta(days=updated_within_days)
        query = query.filter(StringEntry.updated_at >= cutoff)
    if norm_since is not None:
        query = query.filter(StringEntry.updated_at >= norm_since)
    if norm_until is not None:
        query = query.filter(StringEntry.updated_at <= norm_until)
    if batch_id is not None:
        query = query.filter(StringEntry.id.in_(_batch_member_ids(db, project_id, batch_id)))
    return query.distinct()


def filtered_string_query(db: Session, project: Project, filt, *, eager: bool = True):
    """Apply the same JSON filters to batch actions and translation scopes."""
    return string_query(
        db,
        project.id,
        eager=eager,
        module_id=getattr(filt, "module_id", None),
        unassigned_module=getattr(filt, "unassigned_module", None),
        tag_id=getattr(filt, "tag_id", None),
        untagged=getattr(filt, "untagged", None),
        q=getattr(filt, "q", None),
        missing_locale=getattr(filt, "missing_locale", None),
        missing_any_locales=(
            [locale for locale in project.target_languages if locale != project.base_language]
            if getattr(filt, "missing_any", None)
            else None
        ),
        complete_locale=getattr(filt, "complete_locale", None),
        status=getattr(filt, "status", None),
        pending_delete=getattr(filt, "pending_delete", None),
        never_published=getattr(filt, "never_published", None),
        has_unpublished_changes=getattr(filt, "has_unpublished_changes", None),
        deleted=getattr(filt, "deleted", None),
        max_confidence=getattr(filt, "max_confidence", None),
        batch_id=getattr(filt, "batch_id", None),
        updated_within_days=getattr(filt, "updated_within_days", None),
        since=getattr(filt, "since", None),
        until=getattr(filt, "until", None),
    )


def resolve_string_ids(
    db: Session,
    project: Project,
    string_ids: Sequence[uuid.UUID] | None,
    filt,
) -> list[uuid.UUID]:
    if string_ids:
        return list(dict.fromkeys(string_ids))
    if filt is None:
        return []
    q = filtered_string_query(db, project, filt, eager=False)
    return [row.id for row in q.with_entities(StringEntry.id).all()]


def string_selection(
    db: Session, project: Project, payload: StringSelectionRequest
) -> list[StringSelectionEntry]:
    """Read matching IDs and action eligibility in one query without loading catalog rows."""
    if payload.string_ids is not None:
        if not payload.string_ids:
            return []
        query = db.query(StringEntry).filter(
            StringEntry.project_id == project.id,
            _uuid_any(StringEntry.id, payload.string_ids, "selection_ids"),
        )
    elif payload.filter is not None:
        query = filtered_string_query(db, project, payload.filter, eager=False)
    else:
        return []

    rows = query.with_entities(
        StringEntry.id,
        StringEntry.status,
        StringEntry.deleted_at.isnot(None).label("deleted"),
        StringEntry.pending_delete,
        or_(StringEntry.published_key.isnot(None), StringEntry.published_at.isnot(None)).label(
            "released"
        ),
        unpublished_changes_clause().is_(True).label("has_unpublished_changes"),
    ).order_by(StringEntry.id).all()
    return [StringSelectionEntry(**row._mapping) for row in rows]


def validate_locales(project: Project, translations: Collection[str] | None) -> None:
    if not translations:
        return
    if project.base_language in translations:
        raise HTTPException(
            status_code=400,
            detail=f"Base language '{project.base_language}' must be edited through source_text.",
        )
    allowed = set(project.target_languages)
    for locale in translations:
        if locale not in allowed:
            raise HTTPException(status_code=400, detail=f"Locale '{locale}' is not configured")


def load_string_entries(
    db: Session,
    project_id: uuid.UUID,
    ids: Sequence[uuid.UUID],
    *,
    refresh: bool = False,
) -> list[StringEntry]:
    if not ids:
        return []
    query = (
        db.query(StringEntry)
        .options(
            selectinload(StringEntry.translations),
            selectinload(StringEntry.tags),
            joinedload(StringEntry.module),
            joinedload(StringEntry.published_module),
        )
        .filter(
            StringEntry.project_id == project_id,
            _uuid_any(StringEntry.id, ids, "load_string_ids"),
        )
    )
    if refresh:
        query = query.populate_existing()
    return query.all()


def get_string(db: Session, project_id: uuid.UUID, string_id: uuid.UUID) -> StringEntry:
    entry = (
        db.query(StringEntry)
        .options(
            selectinload(StringEntry.translations),
            selectinload(StringEntry.tags),
            joinedload(StringEntry.module),
            joinedload(StringEntry.published_module),
        )
        .filter(StringEntry.id == string_id, StringEntry.project_id == project_id)
        .first()
    )
    if not entry:
        raise HTTPException(status_code=404, detail="String not found")
    return entry


def list_strings(
    db: Session,
    project: Project,
    *,
    module: uuid.UUID | None = None,
    unassigned_module: bool | None = None,
    tag: uuid.UUID | None = None,
    untagged: bool | None = None,
    q: str | None = None,
    missing_locale: str | None = None,
    missing_any: bool | None = None,
    complete_locale: str | None = None,
    status: TranslationStatus | None = None,
    pending_delete: bool | None = None,
    never_published: bool | None = None,
    has_unpublished_changes: bool | None = None,
    deleted: bool | None = None,
    max_confidence: int | None = None,
    batch_id: uuid.UUID | None = None,
    updated_within_days: int | None = None,
    since: datetime | None = None,
    until: datetime | None = None,
    page: int = 1,
    page_size: int = 50,
    sort: str | None = None,
    order: str | None = None,
) -> StringListOut:
    sort_field, sort_order = resolve_string_list_sort(sort, order)
    primary_order, tie_break = string_list_order_clauses(sort_field, sort_order)
    query = string_query(
        db,
        project.id,
        module_id=module,
        unassigned_module=unassigned_module,
        tag_id=tag,
        untagged=untagged,
        q=q,
        missing_locale=missing_locale,
        missing_any_locales=(
            [locale for locale in project.target_languages if locale != project.base_language]
            if missing_any
            else None
        ),
        complete_locale=complete_locale,
        status=status,
        pending_delete=pending_delete,
        never_published=never_published,
        has_unpublished_changes=has_unpublished_changes,
        deleted=deleted,
        max_confidence=max_confidence,
        batch_id=batch_id,
        updated_within_days=updated_within_days,
        since=since,
        until=until,
    )
    total = (
        query.with_entities(func.count(distinct(StringEntry.id))).order_by(None).scalar()
    )
    entries = (
        query.order_by(primary_order, tie_break)
        .offset((page - 1) * page_size)
        .limit(page_size)
        .all()
    )
    return StringListOut(
        items=[serialize_string(e) for e in entries],
        total=total,
        page=page,
        page_size=page_size,
    )


def project_coverage(db: Session, project: Project) -> ProjectCoverageOut:
    """Count working-copy coverage with at most two reads, regardless of locale count."""
    live = string_query(db, project.id, eager=False)
    total = live.with_entities(func.count(StringEntry.id)).scalar() or 0
    locales = [
        locale
        for locale in dict.fromkeys(project.target_languages or [])
        if locale != project.base_language
    ]
    translated = {}
    if total and locales:
        rows = (
            live.join(Translation, Translation.string_id == StringEntry.id)
            .with_entities(Translation.locale, func.count(StringEntry.id))
            .filter(Translation.locale.in_(locales), _translation_has_value())
            .group_by(Translation.locale)
            .all()
        )
        translated = dict(rows)
    return ProjectCoverageOut(
        total=total,
        locales=[
            LocaleCoverageOut(
                locale=locale,
                translated=translated.get(locale, 0),
                missing=total - translated.get(locale, 0),
            )
            for locale in locales
        ],
    )


def live_module_label(entry: StringEntry) -> str:
    """Slug of a live row's module. Null or foreign module_id is 'unassigned'."""
    module = owned_module(entry.project_id, entry.module)
    if module is None or not module.slug:
        return "unassigned"
    return module.slug


def create_string(db: Session, project: Project, payload: StringCreate) -> StringOut:
    from app.services.write_transactions import run_write

    project_id = project.id
    base_language = project.base_language

    def write() -> uuid.UUID:
        entry = _create_string(
            db, project, payload, expected_base_language=base_language
        )
        return entry.id

    string_id = run_write(db, project_id, "create_string", write)
    return serialize_string(get_string(db, project_id, string_id))


def _create_string(
    db: Session,
    project: Project,
    payload: StringCreate,
    *,
    expected_base_language: str | None = None,
) -> StringEntry:
    base_language = (
        expected_base_language if expected_base_language is not None else project.base_language
    )
    if payload.status == TranslationStatus.public:
        lock_publication(db, project.id)
    # Block settings changes until creation commits, including before the first insert.
    db.refresh(project, with_for_update={"read": True})
    if project.base_language != base_language:
        raise HTTPException(
            409,
            detail={
                "code": "base_language_changed",
                "message": "The project base language changed. Refresh the project before adding strings.",
            },
        )
    existing = key_owner(db, project.id, payload.key, payload.module_id)
    if existing:
        raise HTTPException(status_code=409, detail=f"String '{payload.key}' already exists")

    validate_locales(project, payload.translations)
    module_id = require_module_in_project(db, project.id, payload.module_id)

    entry = StringEntry(
        id=uuid.uuid4(),
        project_id=project.id,
        key_policy_allows_duplicates=project.allow_duplicate_keys,
        module_id=module_id,
        key=payload.key,
        source_text=payload.source_text,
        description=payload.description,
        status=TranslationStatus.draft,
    )
    db.add(entry)
    if payload.tag_ids:
        tags = (
            db.query(Tag)
            .filter(Tag.project_id == project.id, Tag.id.in_(payload.tag_ids))
            .all()
        )
        entry.tags = tags
    ensure_translation_rows(db, entry, project)
    if payload.translations:
        apply_translation_values(db, entry, payload.translations, payload.translation_scores)
    if payload.status == TranslationStatus.public:
        promote_string(entry)
        db.flush()
        guard_published_keys(db, project)
    return entry


def lock_strings(
    db: Session, project_id: uuid.UUID, ids: Collection[uuid.UUID]
) -> list[uuid.UUID]:
    """Row-lock strings, then their translations, in id order. Returns the locked ids.

    Lock children too: imports and other writers can update translations directly.
    Every writer takes these locks in the same order, so writers cannot deadlock.
    """
    if not ids:
        return []
    locked = [
        row[0]
        for row in db.query(StringEntry.id)
        .filter(
            StringEntry.project_id == project_id,
            _uuid_any(StringEntry.id, ids, "lock_string_ids"),
        )
        .order_by(StringEntry.id)
        .with_for_update()
        .all()
    ]
    if locked:
        db.query(Translation.id).filter(
            _uuid_any(Translation.string_id, locked, "lock_translation_string_ids")
        ).order_by(
            Translation.id
        ).with_for_update().all()
    return locked


def _locked_editor_entry(
    db: Session, project_id: uuid.UUID, string_id: uuid.UUID
) -> StringEntry:
    if not lock_strings(db, project_id, [string_id]):
        raise HTTPException(status_code=404, detail="String not found")
    return load_string_entries(db, project_id, [string_id], refresh=True)[0]


def _check_editor_expected(entry: StringEntry, payload: StringUpdate) -> None:
    if payload.expected is None:
        if "expected" in payload.model_fields_set:
            raise HTTPException(422, detail="Expected editor values must be an object")
        return  # Legacy API callers retain unconditional PATCH semantics.
    expected = payload.expected.model_dump(exclude_unset=True)
    changes = payload.model_dump(exclude_unset=True, exclude={"expected"})
    current = {
        "key": entry.key,
        "source_text": entry.source_text,
        "description": entry.description,
        "module_id": entry.module_id,
        "tag_ids": [tag.id for tag in entry.tags],
        "status": entry.status,
        "translations": {t.locale: t.value for t in entry.translations},
        "translation_scores": {t.locale: t.confidence for t in entry.translations},
    }
    conflicts = []
    if (
        payload.translations
        and payload.source_text is None
        and "source_text" in expected
        and entry.source_text != expected["source_text"]
    ):
        conflicts.append("source_text")
    for field, desired in changes.items():
        if desired is None and field not in {"description", "module_id"}:
            continue
        if field in {"translations", "translation_scores"}:
            for locale, value in desired.items():
                if locale not in expected.get(field, {}):
                    raise HTTPException(422, detail=f"Missing expected {field}.{locale}")
                default = "" if field == "translations" else None
                saved = current[field].get(locale, default)
                if saved != expected[field][locale] and saved != value:
                    conflicts.append(f"{field}.{locale}")
        else:
            if field not in expected:
                raise HTTPException(422, detail=f"Missing expected {field}")
            saved, original = current[field], expected[field]
            if field == "tag_ids":
                saved, original, desired = set(saved), set(original or []), set(desired)
            if saved != original and saved != desired:
                conflicts.append(field)
    if entry.deleted_at is not None:
        conflicts.append("deleted_at")
    if conflicts:
        raise HTTPException(
            409,
            detail={
                "code": "stale_editor_save",
                "message": "This string changed since you opened it. Review the latest saved values.",
                "fields": conflicts,
                "current": jsonable_encoder(serialize_string(entry)),
            },
        )


def update_string(
    db: Session,
    project: Project,
    string_id: uuid.UUID,
    payload: StringUpdate,
) -> StringOut:
    from app.services.write_transactions import run_write

    project_id = project.id

    def write() -> None:
        _update_string(db, project, string_id, payload)

    run_write(db, project_id, "update_string", write)
    return serialize_string(get_string(db, project_id, string_id))


def _update_string(
    db: Session,
    project: Project,
    string_id: uuid.UUID,
    payload: StringUpdate,
    *,
    refresh_project: bool = True,
) -> None:
    if payload.status in {TranslationStatus.public, TranslationStatus.draft}:
        lock_publication(db, project.id)
    if refresh_project:
        db.refresh(project, with_for_update={"read": True})
    validate_locales(project, payload.translations)
    entry = _locked_editor_entry(db, project.id, string_id)
    _check_editor_expected(entry, payload)
    target_key = payload.key if payload.key is not None else entry.key
    target_module = (
        require_module_in_project(db, project.id, payload.module_id)
        if "module_id" in payload.model_fields_set
        else entry.module_id
    )
    if (target_key, target_module) != (entry.key, entry.module_id):
        if key_owner(db, project.id, target_key, target_module, exclude=entry.id):
            raise HTTPException(status_code=409, detail=f"String '{target_key}' already exists")
    entry.key = target_key
    if payload.source_text is not None:
        entry.source_text = payload.source_text
    if "description" in payload.model_fields_set:
        entry.description = payload.description or None
    if "module_id" in payload.model_fields_set:
        entry.module_id = target_module
    if payload.tag_ids is not None:
        tags = (
            db.query(Tag)
            .filter(Tag.project_id == project.id, Tag.id.in_(payload.tag_ids))
            .all()
        )
        entry.tags = tags
    if payload.translations is not None:
        ensure_translation_rows(db, entry, project)
        apply_translation_values(db, entry, payload.translations, payload.translation_scores)
    if payload.status == TranslationStatus.public:
        promote_string(entry)
        db.flush()
        guard_published_keys(db, project)
    elif payload.status == TranslationStatus.draft:
        unpublish_string(entry)


def upsert_translation(
    db: Session,
    project: Project,
    string_id: uuid.UUID,
    locale: str,
    payload: TranslationUpdate,
) -> StringOut:
    from app.services.write_transactions import run_write

    project_id = project.id
    locale = require_locale_code(locale)

    def write() -> None:
        db.refresh(project, with_for_update={"read": True})
        validate_locales(project, [locale])
        entry = _locked_editor_entry(db, project_id, string_id)
        if "expected" in payload.model_fields_set:
            if payload.expected is None:
                raise HTTPException(422, detail="Expected translation must be a string")
            _check_editor_expected(
                entry,
                StringUpdate(
                    translations={locale: payload.value},
                    expected=StringExpected(translations={locale: payload.expected}),
                ),
            )
        apply_translation_values(db, entry, {locale: payload.value})

    run_write(db, project_id, "upsert_translation", write)
    return serialize_string(get_string(db, project_id, string_id))


def delete_string(db: Session, project: Project, string_id: uuid.UUID) -> None:
    from app.services.write_transactions import run_write

    project_id = project.id

    def write() -> None:
        # Serialize with publication and project settings, then lock and refresh the target string.
        lock_publication(db, project_id)
        db.refresh(project, with_for_update={"read": True})
        entry = _locked_editor_entry(db, project_id, string_id)
        queue_or_soft_delete(entry)

    run_write(db, project_id, "delete_string", write)


def apply_batch(db: Session, project: Project, payload: BatchRequest) -> BatchResult:
    from app.activity import attach_batch
    from app.services.write_transactions import run_write

    action = payload.action
    project_id = project.id
    if action == "restore_last_history":
        from app.services.activities import restore_last_history

        def restore_write() -> BatchResult:
            ids = resolve_string_ids(db, project, payload.string_ids, payload.filter)
            entries = load_string_entries(db, project_id, ids)
            batch_id = uuid.uuid4()
            attach_batch(db, batch_id, "batch")
            affected = restore_last_history(db, project, entries)
            return BatchResult(affected=affected, batch_id=batch_id)

        return run_write(db, project_id, "restore_last_history", restore_write, restore=True)
    fingerprint = (payload.fingerprint or "").strip()
    if action == "publish" and not fingerprint:
        raise HTTPException(
            status_code=400,
            detail={"code": PUBLISH_FINGERPRINT_REQUIRED},
        )

    def write() -> BatchResult:
        if action in _PUBLICATION_BATCH_ACTIONS:
            lock_publication(db, project_id)
        db.refresh(project, with_for_update={"read": True})

        ids = resolve_string_ids(db, project, payload.string_ids, payload.filter)
        locked_ids = lock_strings(db, project_id, ids)

        if action == "publish":
            from app.services.publish_preview import _SCAN_CHUNK_SIZE, scan_publish_review

            scan = scan_publish_review(
                db,
                project,
                locked_ids,
                include_unchanged=False,
                active_only=False,
                load_page=False,
                collect_publishable_ids=True,
            )
            if not fingerprints_match(scan.fingerprint, fingerprint):
                raise HTTPException(
                    status_code=409,
                    detail={"code": PUBLISH_FINGERPRINT_MISMATCH},
                )
            if not locked_ids or not scan.publishable_ids:
                return BatchResult(affected=0, batch_id=uuid.uuid4())
            batch_id = uuid.uuid4()
            attach_batch(db, batch_id, "batch")
            affected = 0
            for offset in range(0, len(scan.publishable_ids), _SCAN_CHUNK_SIZE):
                chunk_ids = scan.publishable_ids[offset : offset + _SCAN_CHUNK_SIZE]
                chunk_entries = load_string_entries(db, project_id, chunk_ids, refresh=True)
                for entry in chunk_entries:
                    if not is_publishable_entry(entry):
                        continue
                    if entry.pending_delete:
                        mark_deleted(entry)
                        affected += 1
                    else:
                        promote_string(entry)
                        affected += 1
                db.flush()
                for entry in chunk_entries:
                    for tr in entry.translations or []:
                        db.expire(tr)
                    db.expire(entry)
            if affected:
                guard_published_keys(db, project)
            return BatchResult(affected=affected, batch_id=batch_id)

        entries = load_string_entries(db, project_id, locked_ids, refresh=True)

        if not locked_ids:
            return BatchResult(affected=0, batch_id=uuid.uuid4())

        batch_id = uuid.uuid4()
        attach_batch(db, batch_id, "batch")

        affected = 0

        if action == "unpublish":
            for entry in entries:
                if entry.deleted_at is not None:
                    continue
                if entry.status != TranslationStatus.draft:
                    unpublish_string(entry)
                    affected += 1
        elif action == "delete":
            for entry in entries:
                if queue_or_soft_delete(entry):
                    affected += 1
        elif action == "discard_changes":
            for entry in entries:
                if discard_working_changes(entry):
                    affected += 1
        elif action == "discard_delete":
            # Mixed batch selections can include tombstones. Only cancel pending removals.
            for entry in entries:
                if entry.deleted_at is None and entry.pending_delete:
                    entry.pending_delete = False
                    affected += 1
        elif action == "restore":
            for entry in entries:
                if restore_string(entry):
                    affected += 1
        elif action == "move_module":
            module_id = payload.payload.get("module_id")
            mid = uuid.UUID(module_id) if module_id else None
            mid = require_module_in_project(db, project_id, mid)
            for entry in entries:
                entry.module_id = mid
                affected += 1
        elif action == "add_tags":
            tag_ids = [uuid.UUID(t) for t in payload.payload.get("tag_ids", [])]
            if len(tag_ids) != 1:
                raise HTTPException(status_code=400, detail="Choose one tag")
            tags = db.query(Tag).filter(Tag.project_id == project_id, Tag.id.in_(tag_ids)).all()
            if tags:
                for entry in entries:
                    if {tag.id for tag in entry.tags} != {tag.id for tag in tags}:
                        entry.tags = tags
                        affected += 1
        elif action == "remove_tags":
            tag_ids = {uuid.UUID(t) for t in payload.payload.get("tag_ids", [])}
            for entry in entries:
                before = len(entry.tags)
                entry.tags = [t for t in entry.tags if t.id not in tag_ids]
                affected += before - len(entry.tags)
        else:
            raise HTTPException(status_code=400, detail=f"Unknown action: {action}")

        return BatchResult(affected=affected, batch_id=batch_id)

    return run_write(db, project_id, f"batch_{action}", write)
