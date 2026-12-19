from enum import IntEnum
from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import HTTPException
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    computed_field,
    field_validator,
    model_validator,
)

from app.helpers import require_max_length
from app.limits import (
    KEY_MAX_LENGTH,
    LOCALE_MAX_LENGTH,
    MODULE_NAME_MAX_LENGTH,
    MODULE_SLUG_MAX_LENGTH,
    TAG_COLOR_MAX_LENGTH,
    TAG_NAME_MAX_LENGTH,
    TEXT_MAX_LENGTH,
)
from app.models import ProjectLayout, TranslationStatus
from app.string_lifecycle import StringState, lifecycle_state, parse_states
from app.timefmt import UtcDateTime


def cap_text_values(values: dict | None) -> dict | None:
    """Dict values cannot take Field(max_length). Raise ValueError so the body is 422."""
    if not values:
        return values
    for item in values.values():
        try:
            require_max_length(item, field="value", limit=TEXT_MAX_LENGTH)
        except HTTPException as exc:
            raise ValueError(exc.detail) from exc
    return values


TextValues = Annotated[dict[str, str], AfterValidator(cap_text_values)]
OptionalTextValues = Annotated[dict[str, str] | None, AfterValidator(cap_text_values)]
OptionalDescriptionValues = Annotated[dict[UUID, str] | None, AfterValidator(cap_text_values)]

# ── Auth ──────────────────────────────────────────────────────────────


class UserOut(BaseModel):
    id: UUID
    email: str
    name: str
    avatar_url: str | None = None

    model_config = {"from_attributes": True}


# ── Languages ─────────────────────────────────────────────────────────


class LanguageOut(BaseModel):
    code: str
    name: str


# ── Projects ──────────────────────────────────────────────────────────


class TranslationContextInput(BaseModel):
    translation_context: str | None = Field(default=None, max_length=500)

    @field_validator("translation_context")
    @classmethod
    def normalize_translation_context(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip() or None


class ProjectCreate(TranslationContextInput):
    name: str = Field(min_length=1, max_length=255)
    slug: str | None = Field(default=None, max_length=128)
    base_language: str | None = None
    target_languages: list[str] = Field(default_factory=list)
    layout: ProjectLayout = ProjectLayout.flat
    allow_duplicate_keys: bool = False


class ProjectUpdate(TranslationContextInput):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    base_language: str | None = None
    target_languages: list[str] | None = None
    layout: ProjectLayout | None = None
    allow_duplicate_keys: bool | None = None

    model_config = {"extra": "forbid"}


class ProjectSummaryOut(BaseModel):
    id: UUID
    name: str
    slug: str
    base_language: str
    target_languages: list[str]
    layout: ProjectLayout
    allow_duplicate_keys: bool
    string_count: int = 0
    created_at: UtcDateTime | None = None
    updated_at: UtcDateTime | None = None
    # Session caller's membership. Null for API-key bootstrap (keys are not roles).
    role: Literal["admin", "editor"] | None = None

    model_config = {"from_attributes": True}


class ProjectOut(ProjectSummaryOut):
    can_change_base_language: bool
    translation_context: str | None = Field(default=None, max_length=500)


class ProjectDelete(BaseModel):
    """Exact slug the UI shows. Missing or mismatched values are rejected with 400."""

    confirm_slug: str | None = None

    model_config = {"extra": "forbid"}


class MemberCreate(BaseModel):
    email: str = Field(min_length=1, max_length=320)
    role: Literal["admin", "editor"]

    model_config = {"extra": "forbid"}

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("Email is required")
        return cleaned


class MemberUpdate(BaseModel):
    role: Literal["admin", "editor"]

    model_config = {"extra": "forbid"}


class MemberOut(BaseModel):
    user_id: UUID
    email: str
    name: str
    role: Literal["admin", "editor"]
    created_at: UtcDateTime | None = None


class LocaleCoverageOut(BaseModel):
    locale: str
    translated: int
    missing: int


class ProjectCoverageOut(BaseModel):
    total: int
    locales: list[LocaleCoverageOut]


class ApiKeyCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class ApiKeyOut(BaseModel):
    id: UUID
    name: str
    key_prefix: str
    created_by: UUID | None = None
    created_at: UtcDateTime | None = None
    last_used_at: UtcDateTime | None = None
    revoked_at: UtcDateTime | None = None

    model_config = {"from_attributes": True}


class ApiKeyCreated(ApiKeyOut):
    key: str  # raw key, shown once


# ── Modules ───────────────────────────────────────────────────────────


class ModuleCreate(TranslationContextInput):
    slug: str = Field(min_length=1, max_length=128, pattern=r"^[a-z][a-z0-9_-]*$")
    name: str = Field(min_length=1, max_length=255)
    description: str | None = None
    position: int = 0


class ModuleUpdate(TranslationContextInput):
    slug: str | None = Field(
        default=None, max_length=MODULE_SLUG_MAX_LENGTH, pattern=r"^[a-z][a-z0-9_-]*$"
    )
    name: str | None = Field(default=None, min_length=1, max_length=MODULE_NAME_MAX_LENGTH)
    description: str | None = None
    position: int | None = None


class ModuleOut(BaseModel):
    id: UUID
    slug: str
    name: str
    description: str | None
    translation_context: str | None = Field(default=None, max_length=500)
    position: int
    string_count: int = 0

    model_config = {"from_attributes": True}


# ── Tags ──────────────────────────────────────────────────────────────


class TagCreate(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    color: str = Field(default="#64748b", max_length=32)


class TagUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=TAG_NAME_MAX_LENGTH)
    color: str | None = Field(default=None, max_length=TAG_COLOR_MAX_LENGTH)


class TagOut(BaseModel):
    id: UUID
    name: str
    color: str
    string_count: int = 0

    model_config = {"from_attributes": True}


# ── Strings / Translations ────────────────────────────────────────────

ConfidenceScore = Annotated[int, Field(ge=0, le=100)]


class UpdatedWithinDays(IntEnum):
    seven = 7
    thirty = 30


class TranslationOut(BaseModel):
    id: UUID | None = None
    locale: str
    value: str
    published_value: str | None = None
    confidence: int | None = None
    updated_at: UtcDateTime | None = None

    model_config = {"from_attributes": True}


class StringOut(BaseModel):
    id: UUID
    key: str
    source_text: str
    description: str | None
    status: TranslationStatus
    pending_delete: bool = False
    deleted_at: UtcDateTime | None = None
    has_unpublished_changes: bool = False
    published_at: UtcDateTime | None = None
    published_key: str | None = None
    published_source_text: str | None = None
    published_module_id: UUID | None = None
    published_module_slug: str | None = None
    module_id: UUID | None = None
    module_slug: str | None = None
    tags: list[TagOut] = Field(default_factory=list)
    created_at: UtcDateTime | None = None
    created_by_type: str | None = None
    created_by_label: str | None = None
    updated_at: UtcDateTime | None = None
    updated_by_type: str | None = None
    updated_by_label: str | None = None
    translations: list[TranslationOut] = Field(default_factory=list)

    @computed_field
    @property
    def state(self) -> StringState:
        return lifecycle_state(
            deleted=self.deleted_at is not None,
            pending=self.pending_delete,
            status=self.status,
            changed=self.published_key is None or self.has_unpublished_changes,
        )

    model_config = {"from_attributes": True}


class StringCreateContent(BaseModel):
    model_config = {"extra": "forbid"}

    key: str = Field(min_length=1, max_length=512)
    source_text: str = Field(min_length=1, max_length=TEXT_MAX_LENGTH)
    description: str | None = Field(default=None, max_length=TEXT_MAX_LENGTH)
    module_id: UUID | None = None
    tag_ids: list[UUID] = Field(default_factory=list, max_length=1)
    translations: TextValues = Field(default_factory=dict)
    translation_scores: dict[str, ConfidenceScore] = Field(default_factory=dict)


class StringCreate(StringCreateContent):
    model_config = {"extra": "ignore"}
    status: TranslationStatus = TranslationStatus.draft


class StringExpected(BaseModel):
    """Original values of fields changed by an editor (null differs from omitted).

    Baselines stay uncapped so a stored value over TEXT_MAX_LENGTH can be replaced.
    """

    model_config = {"extra": "forbid"}

    key: str | None = None
    source_text: str | None = None
    description: str | None = None
    module_id: UUID | None = None
    tag_ids: list[UUID] | None = None
    status: TranslationStatus | None = None
    translations: dict[str, str] = Field(default_factory=dict)
    translation_scores: dict[str, ConfidenceScore | None] = Field(default_factory=dict)


class StringUpdateContent(BaseModel):
    model_config = {"extra": "forbid"}

    key: str | None = Field(default=None, max_length=KEY_MAX_LENGTH)
    source_text: str | None = Field(default=None, max_length=TEXT_MAX_LENGTH)
    description: str | None = Field(default=None, max_length=TEXT_MAX_LENGTH)
    module_id: UUID | None = None
    tag_ids: list[UUID] | None = Field(default=None, max_length=1)
    translations: OptionalTextValues = None
    translation_scores: dict[str, ConfidenceScore | None] | None = None
    expected: StringExpected | None = None


class StringUpdate(StringUpdateContent):
    model_config = {"extra": "ignore"}
    status: TranslationStatus | None = None


class EditorUpdateValues(StringUpdateContent):
    expected: StringExpected

    @model_validator(mode="after")
    def content_expected_only(self) -> "EditorUpdateValues":
        if "status" in self.expected.model_fields_set:
            raise ValueError("Editor proposals cannot change publication status")
        return self


class EditorCreateProposal(BaseModel):
    model_config = {"extra": "forbid"}
    mode: Literal["create"]
    values: StringCreateContent


class EditorUpdateProposal(BaseModel):
    model_config = {"extra": "forbid"}
    mode: Literal["update"]
    string_id: UUID
    values: EditorUpdateValues


EditorProposal = Annotated[EditorCreateProposal | EditorUpdateProposal, Field(discriminator="mode")]


class EditorPreviewRequest(BaseModel):
    proposal: EditorProposal


class EditorSaveRequest(EditorPreviewRequest):
    action: Literal["save_draft", "publish"]
    fingerprint: str | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def require_publication_review(self) -> "EditorSaveRequest":
        if self.action == "publish" and not self.fingerprint:
            raise ValueError("Publication requires a reviewed fingerprint")
        return self


class EditorPreviewOut(BaseModel):
    entry: StringOut
    fingerprint: str


PASTE_MAX_ROWS = 100


class PasteRow(BaseModel):
    """One pasted key. Existing keys update in place; new keys are created as draft."""

    model_config = {"extra": "forbid"}
    key: str = Field(min_length=1, max_length=512)
    # Omitted for a target-language paste: existing strings keep their source and new
    # strings use the key, matching file imports.
    source_text: str | None = Field(default=None, min_length=1, max_length=TEXT_MAX_LENGTH)
    translations: TextValues = Field(default_factory=dict)
    translation_scores: dict[str, ConfidenceScore | None] = Field(default_factory=dict)


class PasteReviewRequest(BaseModel):
    model_config = {"extra": "forbid"}
    module_id: UUID | None = None
    tag_ids: list[UUID] = Field(default_factory=list, max_length=1)
    rows: list[PasteRow] = Field(min_length=1, max_length=PASTE_MAX_ROWS)

    @model_validator(mode="after")
    def unique_keys(self) -> "PasteReviewRequest":
        keys = [row.key for row in self.rows]
        if len(set(keys)) != len(keys):
            raise ValueError("Each pasted key must be unique")
        return self


class PasteReviewItem(BaseModel):
    key: str
    mode: Literal["create", "update"]
    entry: StringOut
    # QA of each non-empty projected translation, so the review checks only what the user edits.
    issues: dict[str, list["QaIssueOut"]] = Field(default_factory=dict)


class PasteReviewOut(BaseModel):
    """Projected working copy of every row and the fingerprint of the catalog it was built on."""

    items: list[PasteReviewItem]
    fingerprint: str


class PasteSaveRequest(PasteReviewRequest):
    action: Literal["draft", "publish"]
    fingerprint: str = Field(min_length=1)


class PasteSaveResult(BaseModel):
    action: Literal["draft", "publish"]
    created: int
    updated: int
    changed: int = Field(description="Rows created or with actual working copy changes.")
    published: int
    batch_id: UUID


class TranslationUpdate(BaseModel):
    value: str = Field(max_length=TEXT_MAX_LENGTH)
    expected: str | None = None


class StringListOut(BaseModel):
    items: list[StringOut]
    total: int
    page: int
    page_size: int


# ── Batch ─────────────────────────────────────────────────────────────


class BatchFilter(BaseModel):
    state: str | None = Field(default=None, description="Comma-separated string lifecycle states")
    module_id: UUID | None = None
    unassigned_module: bool | None = None
    tag_id: UUID | None = None
    untagged: bool | None = None
    q: str | None = None
    missing_locale: str | None = None
    missing_any: bool | None = None
    complete_locale: str | None = None
    status: TranslationStatus | None = None
    pending_delete: bool | None = None
    never_published: bool | None = None
    has_unpublished_changes: bool | None = None
    deleted: bool | None = None
    max_confidence: ConfidenceScore | None = None
    batch_id: UUID | None = None
    updated_within_days: UpdatedWithinDays | None = None
    since: UtcDateTime | None = None
    until: UtcDateTime | None = None

    @model_validator(mode="after")
    def validate_state(self):
        # Validate even when explicit IDs take precedence over filter selection.
        parse_states(
            self.state,
            self.status,
            self.pending_delete,
            self.never_published,
            self.has_unpublished_changes,
            self.deleted,
        )
        return self


class BatchRequest(BaseModel):
    action: Literal[
        "publish",
        "unpublish",
        "delete",
        "discard_changes",
        "discard_delete",
        "restore",
        "restore_last_history",
        "move_module",
        "add_tags",
        "remove_tags",
    ]
    string_ids: list[UUID] | None = None
    filter: BatchFilter | None = None
    payload: dict[str, Any] = Field(default_factory=dict)
    fingerprint: str | None = None


class BatchResult(BaseModel):
    affected: int
    batch_id: UUID


PublishPreviewKind = Literal["new", "update", "removal", "noop"]
PublishPreviewOrder = Literal["key", "kind"]


class PublishPreviewCountsOut(BaseModel):
    new: int = 0
    update: int = 0
    removal: int = 0
    noop: int = 0


class PublishPreviewRequest(BaseModel):
    string_ids: list[UUID] | None = None
    filter: BatchFilter | None = None
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=50, ge=1, le=200)
    kind: PublishPreviewKind | None = None
    order: PublishPreviewOrder = "key"


class PublishPreviewEntriesOut(BaseModel):
    items: list[StringOut]
    fingerprint: str
    total: int = 0
    page: int = 1
    page_size: int = 50
    counts: PublishPreviewCountsOut = Field(default_factory=PublishPreviewCountsOut)


class CliPushBatchOut(PublishPreviewEntriesOut):
    batch_id: UUID
    actor_label: str
    created_at: UtcDateTime | None
    created_count: int
    updated_count: int
    excluded_count: int
    missing_count: int = 0
    review_locales: list[str] = Field(default_factory=list)


class CliPushPublishItem(BaseModel):
    string_id: UUID
    expected_source_text: str
    translations: TextValues
    scores: dict[str, ConfidenceScore | None] = Field(default_factory=dict)


class CliPushPublishRequest(BaseModel):
    fingerprint: str = Field(min_length=1)
    items: list[CliPushPublishItem] = Field(default_factory=list)


# ── Translate ─────────────────────────────────────────────────────────


class TranslateRequest(BatchFilter):
    scope: Literal["missing", "strings", "module", "tag"] = "missing"
    string_ids: list[UUID] | None = None
    locales: list[str] | None = None
    overwrite: bool = False
    page: int = Field(default=1, ge=1)
    page_size: int = Field(default=50, ge=1, le=100)
    descriptions: OptionalDescriptionValues = None
    exclude_cells: dict[UUID, list[str]] = Field(default_factory=dict)


class TranslateProposalRequest(TranslateRequest):
    expected_batch_fingerprint: str | None = Field(default=None, min_length=1)


class TranslationSourceConflict(BaseModel):
    string_id: UUID
    key: str
    expected_source_text: str
    source_text: str


class TranslateResult(BaseModel):
    translated_count: int
    locales: list[str]
    job_id: UUID | None = None
    skipped_source_conflicts: list[TranslationSourceConflict] = Field(default_factory=list)


class TranslatePreviewRequest(BaseModel):
    source_text: str = Field(min_length=1, max_length=TEXT_MAX_LENGTH)
    description: str | None = Field(default=None, max_length=TEXT_MAX_LENGTH)
    module_id: UUID | None = None
    locales: list[str] | None = None


class QaIssueOut(BaseModel):
    """Advisory finding. Save, apply, and publish ignore these."""

    code: str
    severity: Literal["error", "warning"]
    message: str
    start: int | None = None
    end: int | None = None
    detail: dict[str, Any] | None = None


class TranslationMemoryMatch(BaseModel):
    string_id: UUID
    key: str
    module_id: UUID | None = None
    module_slug: str | None = None
    matched_source_text: str
    translation: str
    exact: bool
    similarity: float
    issues: list[QaIssueOut] = Field(default_factory=list)


class TranslationMemoryRequest(BaseModel):
    source_text: str = Field(min_length=1, max_length=TEXT_MAX_LENGTH)
    locales: list[str] | None = None
    string_id: UUID | None = None
    expected_source_text: str | None = None

    @model_validator(mode="after")
    def require_source_baseline(self) -> "TranslationMemoryRequest":
        if self.string_id is not None and self.expected_source_text is None:
            raise ValueError("Existing string lookups require expected_source_text")
        return self


class TranslationMemoryResult(BaseModel):
    source_text: str
    matches: dict[str, list[TranslationMemoryMatch]]


class TranslatePreviewResult(BaseModel):
    translations: dict[str, str]
    scores: dict[str, ConfidenceScore] = Field(default_factory=dict)
    issues: dict[str, list[QaIssueOut]] = Field(default_factory=dict)


class TranslatePreviewBatchItem(BaseModel):
    id: str = Field(min_length=1, max_length=512)
    source_text: str = Field(min_length=1, max_length=TEXT_MAX_LENGTH)
    locales: list[str] = Field(min_length=1)


class TranslatePreviewBatchRequest(BaseModel):
    """Translate unsaved text (for example pasted rows). Stores nothing."""

    module_id: UUID | None = None
    items: list[TranslatePreviewBatchItem] = Field(min_length=1, max_length=20)


class TranslatePreviewBatchResultItem(TranslatePreviewResult):
    id: str


class TranslatePreviewBatchResult(BaseModel):
    items: list[TranslatePreviewBatchResultItem]


class TranslationQaRequest(BaseModel):
    source_text: str = Field(max_length=TEXT_MAX_LENGTH)
    translation: str = Field(max_length=TEXT_MAX_LENGTH)
    locale: str = Field(min_length=1, max_length=LOCALE_MAX_LENGTH)


class TranslationQaResult(BaseModel):
    locale: str
    issues: list[QaIssueOut]


class TranslateProposalItem(BaseModel):
    string_id: UUID
    key: str
    source_text: str
    status: str
    module_id: UUID | None = None
    module_slug: str | None = None
    module_name: str | None = None
    description: str | None = None
    translations: dict[str, str]
    scores: dict[str, ConfidenceScore] = Field(default_factory=dict)
    issues: dict[str, list[QaIssueOut]] = Field(default_factory=dict)
    memory: dict[str, list[TranslationMemoryMatch]] = Field(default_factory=dict)
    memory_error: str | None = None
    existing_translations: dict[str, str] = Field(default_factory=dict)
    existing_publishable: bool | None = None
    published_translation_differences: dict[str, str] | None = None
    publishable_without_translation_changes: bool | None = None


class TranslateProposalsResult(BaseModel):
    locales: list[str]
    items: list[TranslateProposalItem]
    job_id: UUID | None = None
    total: int = 0
    page: int = 1
    page_size: int = 50


class TranslateReviewItem(BaseModel):
    """A reviewed row. Description edits are not part of review; unknown fields are rejected."""

    model_config = ConfigDict(extra="forbid")

    string_id: UUID
    expected_source_text: str
    translations: TextValues
    scores: dict[str, ConfidenceScore] = Field(default_factory=dict)


class TranslateApplyItem(TranslateReviewItem):
    model_config = ConfigDict(extra="ignore")

    description: str | None = Field(default=None, max_length=TEXT_MAX_LENGTH)
    # Baseline of the stored description; may exceed TEXT_MAX_LENGTH.
    expected_description: str | None = None

    @model_validator(mode="after")
    def require_description_baseline(self) -> "TranslateApplyItem":
        if (
            "description" in self.model_fields_set
            and "expected_description" not in self.model_fields_set
        ):
            raise ValueError("Description writes require expected_description")
        return self


class TranslateApplyRequest(BaseModel):
    items: list[TranslateApplyItem] = Field(max_length=100)


class TranslateApplyResult(BaseModel):
    translated_count: int
    batch_id: UUID
    locales: list[str]


class TranslateReviewRequest(BaseModel):
    """Reviewed AI-review rows. Each translation fills a cell that was empty at review."""

    items: list[TranslateReviewItem] = Field(min_length=1, max_length=100)


class TranslateReviewOut(BaseModel):
    """Full proposed strings (working copy after save) and the publication fingerprint."""

    items: list[StringOut]
    fingerprint: str


class TranslateSaveRequest(TranslateReviewRequest):
    action: Literal["draft", "publish"]
    # Required for publish: the fingerprint of the review the user saw.
    fingerprint: str | None = None


class TranslateSaveResult(BaseModel):
    action: Literal["draft", "publish"]
    translated_count: int
    string_count: int
    published_count: int
    batch_id: UUID


class TranslateJobProgress(BaseModel):
    phase: str
    chunks_done: int = 0
    chunks_total: int = 0


class JobOut(BaseModel):
    id: UUID
    kind: str
    status: str
    result: dict[str, Any] | None = None
    error: str | None = None
    created_at: UtcDateTime | None = None
    completed_at: UtcDateTime | None = None
    progress: TranslateJobProgress | None = None

    model_config = {"from_attributes": True}


class JobAcceptedOut(BaseModel):
    """202 body when a large import or undo runs as a background job."""

    job_id: UUID
    status: str
    kind: str


# ── Import / Export ───────────────────────────────────────────────────


class ImportPayload(BaseModel):
    strings: dict[str, str] | None = None
    modules: dict[str, dict[str, dict[str, str]]] | None = None
    base_language: str | None = None


class ExpectedSource(BaseModel):
    string_id: UUID
    source_revision: Annotated[int, Field(strict=True, ge=1)]
    source_hash: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class CheckedImportPayload(ImportPayload):
    base_language: str
    expected_sources: dict[str, ExpectedSource | None]

    @model_validator(mode="after")
    def check_sources(self):
        if (self.strings is None) == (self.modules is None):
            raise ValueError("Provide exactly one of strings or modules")
        keys = set(self.strings or {})
        for slug, locales in (self.modules or {}).items():
            if slug != slug.strip() or set(locales) != {self.base_language}:
                raise ValueError("Expected canonical module slugs and base-language strings only")
            keys.update(f"{slug}/{key}" for key in locales[self.base_language])
        if keys != self.expected_sources.keys():
            raise ValueError("expected_sources must match the submitted keys exactly")
        return self


class ImportDiffItem(BaseModel):
    key: str
    source_text: str


class ImportDiff(BaseModel):
    create: list[ImportDiffItem] = Field(default_factory=list)
    update: list[ImportDiffItem] = Field(default_factory=list)
    orphan: list[ImportDiffItem] = Field(default_factory=list)
    create_count: int = 0
    update_count: int = 0
    orphan_count: int = 0


class ImportResult(BaseModel):
    created: int = 0
    updated: int = 0
    total: int = 0
    dry_run: bool = False
    diff: ImportDiff | None = None
    batch_id: UUID | None = None


class SyncStateOut(BaseModel):
    """Pending-remove and tombstone identities for CLI status."""

    allow_duplicate_keys: bool
    stage: str
    layout: str
    base_language: str
    locales: list[str] = Field(default_factory=list)
    exported: list[str] = Field(default_factory=list)
    pending_remove: list[str] = Field(default_factory=list)
    tombstones: list[str] = Field(default_factory=list)


# ── Activities ────────────────────────────────────────────────────────


class ActivityChangeOut(BaseModel):
    field: str
    before: str | None = None
    after: str | None = None
    locale: str | None = None
    scope: Literal["draft", "published"] = "draft"
    kind: Literal["field", "translation", "tags"] = "field"


class ActivityCoreOut(BaseModel):
    id: UUID
    actor_type: str
    actor_id: str | None
    actor_label: str
    action: str
    entity_type: str
    entity_id: str
    string_id: UUID | None
    locale: str | None
    event_type: str
    summary: str
    batch_id: UUID | None
    batch_kind: str | None
    revert_of_id: UUID | None
    reverted_by_id: UUID | None
    is_revertible: bool
    created_at: UtcDateTime | None
    changed: list[ActivityChangeOut] = Field(default_factory=list)

    model_config = {"from_attributes": True}


class ActivityOut(ActivityCoreOut):
    before: dict[str, Any] | None
    after: dict[str, Any] | None


class ActivityListItemOut(ActivityCoreOut):
    string_key: str | None = None
    changed_count: int = 0
    is_history_restorable: bool = False
    restore_blocked_reason: str | None = None


class RestoreVersionOut(ActivityOut):
    notice: str
    pending_delete: bool = False


class ActivityLinkOut(BaseModel):
    id: UUID
    summary: str
    created_at: UtcDateTime | None = None


class ActivityDetailOut(ActivityCoreOut):
    string_key: str | None = None
    module_name: str | None = None
    is_history_restorable: bool = False
    restore_blocked_reason: str | None = None
    revert_of: ActivityLinkOut | None = None
    reverted_by: ActivityLinkOut | None = None


class ActivityListOut(BaseModel):
    items: list[ActivityListItemOut]
    total: int
    page: int
    page_size: int


class ActivityFeedChildOut(BaseModel):
    id: UUID
    event_type: str
    summary: str
    string_id: UUID | None = None
    string_key: str | None = None
    locale: str | None = None
    changed: list[ActivityChangeOut] = Field(default_factory=list)
    changed_count: int = 0


class ActivityFeedCardOut(BaseModel):
    id: str
    kind: Literal["single", "batch"]
    event_type: str
    summary: str
    actor_type: str
    actor_label: str
    created_at: UtcDateTime | None
    string_id: UUID | None = None
    string_key: str | None = None
    locale: str | None = None
    batch_id: UUID | None = None
    batch_kind: str | None = None
    children_count: int = 1
    is_undoable: bool = False
    counts: dict[str, int] = Field(default_factory=dict)
    changed: list[ActivityChangeOut] = Field(default_factory=list)
    changed_count: int = 0
    children: list[ActivityFeedChildOut] = Field(default_factory=list)


class ActivityFeedOut(BaseModel):
    items: list[ActivityFeedCardOut]
    total: int
    page: int
    page_size: int


class RevertPreviewConflictOut(BaseModel):
    activity_id: UUID
    string_key: str | None = None


class RevertPreviewItemOut(BaseModel):
    activity_id: UUID
    string_id: UUID | None = None
    string_key: str | None = None
    outcome: Literal["restore_values", "move_to_deleted", "recreate", "already_reverted", "missing"]
    conflict: bool = False
    blocked_reason: str | None = None
    affects_published: bool = False
    change_count: int = 0
    changes: list[ActivityChangeOut] = Field(default_factory=list)


class RevertPreviewOutcomeCountsOut(BaseModel):
    restore_values: int = 0
    move_to_deleted: int = 0
    recreate: int = 0
    already_reverted: int = 0
    missing: int = 0


class RevertPreviewOut(BaseModel):
    can_revert: bool = True
    blocked_reason: str | None = None
    items: list[RevertPreviewItemOut]
    conflicts: list[RevertPreviewConflictOut] = Field(default_factory=list)
    total: int
    conflict_count: int
    requires_force: bool
    affects_published: bool
    outcome_counts: RevertPreviewOutcomeCountsOut


class RestorePreviewOut(BaseModel):
    string_id: UUID
    activity_id: UUID
    can_restore: bool
    blocked_reason: str | None = None
    already_matches: bool = False
    pending_delete: bool = False
    notice: str | None = None
    changes: list[ActivityChangeOut] = Field(default_factory=list)
