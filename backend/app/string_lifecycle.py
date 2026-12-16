"""Shared lifecycle rules for catalog SQL, response models, and publication reviews."""

from enum import StrEnum

from fastapi import HTTPException
from sqlalchemy import and_, case, exists, false, func, or_, select, true

from app.models import StringEntry, Translation, TranslationStatus
from app.translation_text import WHITESPACE, has_translation_value


class StringState(StrEnum):
    draft = "draft"
    published = "published"
    changed = "changed"
    deleting = "deleting"
    deleted = "deleted"


def parse_states(state: str | None, *legacy_filters: object) -> set[StringState] | None:
    if state is None:
        return None
    if any(value is not None for value in legacy_filters):
        raise HTTPException(400, "Cannot combine state with legacy status filters")
    try:
        return {StringState(token) for token in state.split(",")}
    except ValueError as exc:
        raise HTTPException(400, "Invalid string lifecycle state") from exc


def _rules(*, deleted, pending, draft, changed):
    # Use the same precedence for Python booleans and SQL CASE predicates.
    # A queued removal from before the unpublish fix can still have draft status.
    return (
        (deleted, StringState.deleted),
        (pending, StringState.deleting),
        (draft, StringState.draft),
        (changed, StringState.changed),
    )


def lifecycle_state(
    *, deleted: bool, pending: bool, status: TranslationStatus | str, changed: bool
) -> StringState:
    rules = _rules(
        deleted=deleted, pending=pending, draft=status == TranslationStatus.draft, changed=changed
    )
    return next((state for matches, state in rules if matches), StringState.published)


def translation_for_diff(value: str | None) -> str:
    return value if has_translation_value(value) else ""


def _translation_for_diff_sql(column):
    return case((func.btrim(column, WHITESPACE) != "", column), else_="")


def snapshot_diff_clause():
    translation_diff = exists(
        select(Translation.id).where(
            Translation.string_id == StringEntry.id,
            _translation_for_diff_sql(Translation.value)
            != _translation_for_diff_sql(Translation.published_value),
        )
    )
    return or_(
        StringEntry.key.is_distinct_from(StringEntry.published_key),
        StringEntry.source_text.is_distinct_from(StringEntry.published_source_text),
        StringEntry.module_id.is_distinct_from(StringEntry.published_module_id),
        translation_diff,
    )


def lifecycle_expression():
    return case(
        *_rules(
            deleted=StringEntry.deleted_at.is_not(None),
            pending=StringEntry.pending_delete,
            draft=StringEntry.status == TranslationStatus.draft,
            changed=snapshot_diff_clause(),
        ),
        else_=StringState.published,
    )


def lifecycle_filter(states: set[StringState]):
    """Build an index-friendly SQL predicate matching lifecycle_expression().in_(states)."""
    selected = set(states)
    if not selected:
        return false()
    if len(selected) == len(StringState):
        return true()

    live = StringEntry.deleted_at.is_(None)
    pending = StringEntry.pending_delete.is_(True)
    not_pending = StringEntry.pending_delete.is_(False)
    is_draft = StringEntry.status == TranslationStatus.draft
    is_public = StringEntry.status != TranslationStatus.draft

    live_branches = []
    if StringState.deleting in selected:
        live_branches.append(pending)
    if StringState.draft in selected:
        live_branches.append(and_(not_pending, is_draft))

    wants_changed = StringState.changed in selected
    wants_published = StringState.published in selected
    if wants_changed and wants_published:
        live_branches.append(and_(not_pending, is_public))
    elif wants_changed:
        live_branches.append(and_(not_pending, is_public, snapshot_diff_clause()))
    elif wants_published:
        live_branches.append(and_(not_pending, is_public, ~snapshot_diff_clause()))

    include_deleted = StringState.deleted in selected
    if not live_branches:
        return StringEntry.deleted_at.is_not(None)
    if len(selected) == len(StringState) - 1 and not include_deleted:
        return live

    live_clause = and_(live, or_(*live_branches))
    if include_deleted:
        return or_(StringEntry.deleted_at.is_not(None), live_clause)
    return live_clause
