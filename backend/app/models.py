import enum
import uuid
from datetime import UTC, datetime

from sqlalchemy import (
    DDL,
    JSON,
    BigInteger,
    Boolean,
    DateTime,
    Enum,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    Uuid,
    event,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.database import Base
from app.limits import (
    ACTOR_LABEL_MAX_LENGTH,
    API_KEY_NAME_MAX_LENGTH,
    AVATAR_URL_MAX_LENGTH,
    EMAIL_MAX_LENGTH,
    KEY_MAX_LENGTH,
    LOCALE_MAX_LENGTH,
    MODULE_NAME_MAX_LENGTH,
    MODULE_SLUG_MAX_LENGTH,
    OIDC_ISSUER_MAX_LENGTH,
    OIDC_SUB_MAX_LENGTH,
    PROJECT_NAME_MAX_LENGTH,
    PROJECT_SLUG_MAX_LENGTH,
    TAG_COLOR_MAX_LENGTH,
    TAG_NAME_MAX_LENGTH,
    USER_NAME_MAX_LENGTH,
)
from app.source_revision import SOURCE_REVISION_DDL_V1

# Tests and benchmarks create metadata directly; production uses Alembic.
event.listen(
    Base.metadata,
    "before_create",
    DDL("CREATE EXTENSION IF NOT EXISTS pg_trgm").execute_if(dialect="postgresql"),
)


def _utcnow() -> datetime:
    return datetime.now(UTC)


class TranslationStatus(str, enum.Enum):
    draft = "draft"
    public = "public"


class ProjectLayout(str, enum.Enum):
    flat = "flat"
    modular = "modular"


class ActorType(str, enum.Enum):
    user = "user"
    api_key = "api_key"
    system = "system"


class ActivityAction(str, enum.Enum):
    create = "create"
    update = "update"
    delete = "delete"


class EntityType(str, enum.Enum):
    string = "string"
    translation = "translation"
    module = "module"
    tag = "tag"
    project = "project"
    api_key = "api_key"


class BatchKind(str, enum.Enum):
    cli_push = "cli_push"
    import_ = "import"
    excel_import = "excel_import"
    batch = "batch"
    translate = "translate"
    revert = "revert"
    snapshot_restore = "snapshot_restore"


class JobStatus(str, enum.Enum):
    pending = "pending"
    running = "running"
    completed = "completed"
    failed = "failed"


class MemberRole(str, enum.Enum):
    admin = "admin"
    editor = "editor"


class User(Base):
    __tablename__ = "users"
    __table_args__ = (UniqueConstraint("oidc_issuer", "oidc_sub", name="uq_user_oidc"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    email: Mapped[str] = mapped_column(String(EMAIL_MAX_LENGTH), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(USER_NAME_MAX_LENGTH), nullable=False, default="")
    avatar_url: Mapped[str | None] = mapped_column(String(AVATAR_URL_MAX_LENGTH), nullable=True)
    oidc_issuer: Mapped[str] = mapped_column(String(OIDC_ISSUER_MAX_LENGTH), nullable=False)
    oidc_sub: Mapped[str] = mapped_column(String(OIDC_SUB_MAX_LENGTH), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    token_version: Mapped[int] = mapped_column(Integer, nullable=False, default=0, server_default="0")

    api_keys: Mapped[list["ApiKey"]] = relationship(back_populates="creator")
    memberships: Mapped[list["ProjectMember"]] = relationship(
        back_populates="user", cascade="all, delete-orphan"
    )


class Project(Base):
    __tablename__ = "projects"
    __table_args__ = (UniqueConstraint("id", "allow_duplicate_keys", name="uq_project_key_policy"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(PROJECT_NAME_MAX_LENGTH), nullable=False)
    translation_context: Mapped[str | None] = mapped_column(Text, nullable=True)
    slug: Mapped[str] = mapped_column(
        String(PROJECT_SLUG_MAX_LENGTH, collation="C"),
        nullable=False,
        unique=True,
        index=True,
    )
    base_language: Mapped[str] = mapped_column(
        String(LOCALE_MAX_LENGTH), nullable=False, default="vi"
    )
    target_languages: Mapped[list] = mapped_column(JSON, nullable=False, default=list)
    layout: Mapped[ProjectLayout] = mapped_column(
        Enum(ProjectLayout, native_enum=False), nullable=False, default=ProjectLayout.flat
    )
    allow_duplicate_keys: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    strings: Mapped[list["StringEntry"]] = relationship(
        back_populates="project",
        cascade="all, delete-orphan",
        foreign_keys="StringEntry.project_id",
    )
    modules: Mapped[list["Module"]] = relationship(
        back_populates="project", cascade="all, delete-orphan"
    )
    tags: Mapped[list["Tag"]] = relationship(back_populates="project", cascade="all, delete-orphan")
    api_keys: Mapped[list["ApiKey"]] = relationship(
        back_populates="project", cascade="all, delete-orphan"
    )
    activities: Mapped[list["Activity"]] = relationship(
        back_populates="project", cascade="all, delete-orphan"
    )
    members: Mapped[list["ProjectMember"]] = relationship(
        back_populates="project", cascade="all, delete-orphan"
    )


class ProjectMember(Base):
    """Project role. Authorization reads this row, never projects.created_by."""

    __tablename__ = "project_members"
    __table_args__ = (UniqueConstraint("project_id", "user_id", name="uq_project_member"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE")
    )
    user_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    role: Mapped[MemberRole] = mapped_column(
        Enum(
            MemberRole,
            native_enum=False,
            length=16,
            create_constraint=True,
            name="ck_project_members_role",
        ),
        nullable=False,
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    project: Mapped["Project"] = relationship(back_populates="members")
    user: Mapped["User"] = relationship(back_populates="memberships")


class ApiKey(Base):
    __tablename__ = "api_keys"

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    name: Mapped[str] = mapped_column(String(API_KEY_NAME_MAX_LENGTH), nullable=False)
    key_prefix: Mapped[str] = mapped_column(String(16), nullable=False, index=True)
    key_hash: Mapped[str] = mapped_column(String(128), nullable=False, unique=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    project: Mapped["Project"] = relationship(back_populates="api_keys")
    creator: Mapped["User | None"] = relationship(back_populates="api_keys")


class Module(Base):
    __tablename__ = "modules"
    __table_args__ = (
        UniqueConstraint("project_id", "slug", name="uq_project_module_slug"),
        # Composite FK target so strings can require module.project_id = string.project_id.
        UniqueConstraint("project_id", "id", name="uq_module_project_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    slug: Mapped[str] = mapped_column(String(MODULE_SLUG_MAX_LENGTH, collation="C"), nullable=False)
    name: Mapped[str] = mapped_column(String(MODULE_NAME_MAX_LENGTH), nullable=False)
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    translation_context: Mapped[str | None] = mapped_column(Text, nullable=True)
    position: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    project: Mapped["Project"] = relationship(back_populates="modules")
    strings: Mapped[list["StringEntry"]] = relationship(
        back_populates="module", foreign_keys="StringEntry.module_id"
    )


class Tag(Base):
    __tablename__ = "tags"
    __table_args__ = (UniqueConstraint("project_id", "name", name="uq_project_tag_name"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    name: Mapped[str] = mapped_column(String(TAG_NAME_MAX_LENGTH, collation="C"), nullable=False)
    color: Mapped[str] = mapped_column(
        String(TAG_COLOR_MAX_LENGTH), nullable=False, default="#64748b"
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    project: Mapped["Project"] = relationship(back_populates="tags")
    strings: Mapped[list["StringEntry"]] = relationship(
        secondary="string_tags", back_populates="tags"
    )


class StringTag(Base):
    """Association rows. The composite primary key already enforces uniqueness.

    Postgres folds a same-column unique constraint into that primary key.
    Revision r7d05b6c8901 renames it to string_tags_pkey, so the model does
    not declare a second constraint.
    """

    __tablename__ = "string_tags"

    string_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("strings.id", ondelete="CASCADE"), primary_key=True
    )
    tag_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("tags.id", ondelete="CASCADE"), primary_key=True
    )


class StringEntry(Base):
    __tablename__ = "strings"
    __table_args__ = (
        Index(
            "ix_strings_published_source_trgm",
            "published_source_text",
            postgresql_using="gin",
            postgresql_ops={"published_source_text": "gin_trgm_ops"},
            postgresql_where=text(
                "status = 'public' AND deleted_at IS NULL AND published_source_text IS NOT NULL"
            ),
        ),
        Index(
            "uq_project_key_alive",
            "project_id",
            "key",
            unique=True,
            postgresql_where=text("deleted_at IS NULL AND NOT key_policy_allows_duplicates"),
        ),
        Index(
            "uq_project_module_key_alive",
            "project_id",
            "module_id",
            "key",
            unique=True,
            postgresql_nulls_not_distinct=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
        ForeignKeyConstraint(
            ["project_id", "key_policy_allows_duplicates"],
            ["projects.id", "projects.allow_duplicate_keys"],
            name="fk_strings_key_policy",
            onupdate="CASCADE",
            ondelete="CASCADE",
        ),
        Index(
            "ix_strings_project_updated_at_alive",
            "project_id",
            "updated_at",
            postgresql_where=text("deleted_at IS NULL"),
        ),
        # NO ACTION (not SET NULL): a composite SET NULL would also clear project_id.
        # DEFERRABLE so the check runs at commit, after the single-column
        # ON DELETE SET NULL triggers. Trigger order is not stable after
        # pg_dump restore or create_all; module delete also nulls the refs
        # in the application before the module row is removed.
        ForeignKeyConstraint(
            ["project_id", "module_id"],
            ["modules.project_id", "modules.id"],
            name="fk_strings_project_module",
            ondelete="NO ACTION",
            deferrable=True,
            initially="DEFERRED",
        ),
        ForeignKeyConstraint(
            ["project_id", "published_module_id"],
            ["modules.project_id", "modules.id"],
            name="fk_strings_project_published_module",
            ondelete="NO ACTION",
            deferrable=True,
            initially="DEFERRED",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    module_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("modules.id", ondelete="SET NULL"), nullable=True, index=True
    )
    key_policy_allows_duplicates: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=text("false")
    )
    key: Mapped[str] = mapped_column(
        String(KEY_MAX_LENGTH, collation="C"), nullable=False, index=True
    )
    source_text: Mapped[str] = mapped_column(Text, nullable=False)
    source_revision: Mapped[int] = mapped_column(BigInteger, nullable=False, server_default="1")
    description: Mapped[str | None] = mapped_column(Text, nullable=True)
    status: Mapped[TranslationStatus] = mapped_column(
        Enum(TranslationStatus, native_enum=False),
        nullable=False,
        default=TranslationStatus.draft,
    )
    published_key: Mapped[str | None] = mapped_column(
        String(KEY_MAX_LENGTH, collation="C"), nullable=True
    )
    published_module_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True),
        ForeignKey(
            "modules.id", name="fk_strings_published_module_id_modules", ondelete="SET NULL"
        ),
        nullable=True,
        index=True,
    )
    published_source_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    published_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    pending_delete: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    created_by_type: Mapped[ActorType | None] = mapped_column(
        Enum(ActorType, native_enum=False), nullable=True
    )
    created_by_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_by_label: Mapped[str | None] = mapped_column(
        String(ACTOR_LABEL_MAX_LENGTH), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
    updated_by_type: Mapped[ActorType | None] = mapped_column(
        Enum(ActorType, native_enum=False), nullable=True
    )
    updated_by_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    updated_by_label: Mapped[str | None] = mapped_column(
        String(ACTOR_LABEL_MAX_LENGTH), nullable=True
    )

    project: Mapped["Project"] = relationship(back_populates="strings", foreign_keys=[project_id])
    module: Mapped["Module | None"] = relationship(
        back_populates="strings", foreign_keys=[module_id]
    )
    published_module: Mapped["Module | None"] = relationship(
        foreign_keys=[published_module_id]
    )
    translations: Mapped[list["Translation"]] = relationship(
        back_populates="string_entry", cascade="all, delete-orphan"
    )
    tags: Mapped[list["Tag"]] = relationship(
        secondary="string_tags", back_populates="strings"
    )


for statement in SOURCE_REVISION_DDL_V1:
    event.listen(
        StringEntry.__table__, "after_create", DDL(statement).execute_if(dialect="postgresql")
    )


class Translation(Base):
    __tablename__ = "translations"
    __table_args__ = (UniqueConstraint("string_id", "locale", name="uq_string_locale"),)

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    string_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("strings.id", ondelete="CASCADE"), index=True
    )
    locale: Mapped[str] = mapped_column(String(LOCALE_MAX_LENGTH), nullable=False)
    value: Mapped[str] = mapped_column(Text, nullable=False, default="")
    published_value: Mapped[str | None] = mapped_column(Text, nullable=True)
    confidence: Mapped[int | None] = mapped_column(Integer, nullable=True)
    updated_by: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )

    string_entry: Mapped["StringEntry"] = relationship(back_populates="translations")


class Activity(Base):
    __tablename__ = "activities"
    __table_args__ = (
        Index("ix_activities_project_created_at", "project_id", "created_at"),
        Index("ix_activities_project_batch_id", "project_id", "batch_id"),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    actor_type: Mapped[ActorType] = mapped_column(Enum(ActorType, native_enum=False), nullable=False)
    actor_id: Mapped[str | None] = mapped_column(String(64), nullable=True)
    actor_label: Mapped[str] = mapped_column(
        String(ACTOR_LABEL_MAX_LENGTH), nullable=False, default="system"
    )
    action: Mapped[ActivityAction] = mapped_column(
        Enum(ActivityAction, native_enum=False), nullable=False
    )
    entity_type: Mapped[EntityType] = mapped_column(
        Enum(EntityType, native_enum=False), nullable=False
    )
    entity_id: Mapped[str] = mapped_column(String(64), nullable=False)
    string_id: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), nullable=True, index=True
    )
    locale: Mapped[str | None] = mapped_column(String(LOCALE_MAX_LENGTH), nullable=True)
    before: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    after: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False, default="string.updated", index=True)
    summary: Mapped[str] = mapped_column(Text, nullable=False, default="")
    batch_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True, index=True)
    batch_kind: Mapped[BatchKind | None] = mapped_column(
        Enum(
            BatchKind,
            native_enum=False,
            values_callable=lambda x: [e.value for e in x],
        ),
        nullable=True,
    )
    revert_of_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    reverted_by_id: Mapped[uuid.UUID | None] = mapped_column(Uuid(as_uuid=True), nullable=True)
    is_revertible: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        default=_utcnow,
        index=True,
    )

    project: Mapped["Project"] = relationship(back_populates="activities")


# Keep these predicates literal so PostgreSQL can use the partial indexes with prepared queries.
ACTIVE_JOB_PREDICATE = text("status IN ('pending', 'running')")
TERMINAL_JOB_PREDICATE = text("status IN ('completed', 'failed')")


class Job(Base):
    __tablename__ = "jobs"
    __table_args__ = (
        Index("ix_jobs_active_created_at", "created_at", postgresql_where=ACTIVE_JOB_PREDICATE),
        Index(
            "ix_jobs_terminal_completed_at", "completed_at", postgresql_where=TERMINAL_JOB_PREDICATE
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(Uuid(as_uuid=True), primary_key=True, default=uuid.uuid4)
    project_id: Mapped[uuid.UUID] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("projects.id", ondelete="CASCADE"), index=True
    )
    kind: Mapped[str] = mapped_column(String(64), nullable=False, default="translate")
    status: Mapped[JobStatus] = mapped_column(
        Enum(JobStatus, native_enum=False), nullable=False, default=JobStatus.pending
    )
    payload: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    result: Mapped[dict | None] = mapped_column(JSON, nullable=True)
    error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_by: Mapped[uuid.UUID | None] = mapped_column(
        Uuid(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    completed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)

    @property
    def progress(self) -> dict | None:
        payload = self.payload
        if not isinstance(payload, dict):
            return None
        raw = payload.get("progress")
        return raw if isinstance(raw, dict) else None
