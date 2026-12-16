"""Shared lifecycle rules for catalog SQL, response models, and publication reviews."""

from enum import StrEnum

from fastapi import HTTPException
from sqlalchemy import case, exists, func, or_, select

from app.models import StringEntry, Translation, TranslationStatus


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


# Use the same characters in Python and Postgres regardless of database collation.
_WHITESPACE = (
    " \t\n\r\v\f\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
    "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def translation_for_diff(value: str | None) -> str:
    return value if value and value.strip(_WHITESPACE) else ""


def _translation_for_diff_sql(column):
    return case((func.btrim(column, _WHITESPACE) != "", column), else_="")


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
