"""Index active job recovery and terminal job retention.

Revision ID: w2c50a1b3456
Revises: v1b49f0a2345
"""

import sqlalchemy as sa

from alembic import op

revision = "w2c50a1b3456"
down_revision = "v1b49f0a2345"
branch_labels = None
depends_on = None

_INDEXES = (
    ("ix_jobs_active_created_at", "created_at", "status IN ('pending', 'running')"),
    ("ix_jobs_terminal_completed_at", "completed_at", "status IN ('completed', 'failed')"),
)


def upgrade() -> None:
    context = op.get_context()
    with context.autocommit_block():
        for name, column, predicate in _INDEXES:
            if not context.as_sql:
                valid = op.get_bind().scalar(
                    sa.text("SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(:name)"),
                    {"name": name},
                )
                # An interrupted concurrent build can leave an invalid index with this name.
                if valid is False:
                    op.drop_index(name, table_name="jobs", postgresql_concurrently=True)
            op.create_index(
                name,
                "jobs",
                [column],
                postgresql_where=sa.text(predicate),
                postgresql_concurrently=True,
                if_not_exists=True,
            )


def downgrade() -> None:
    with op.get_context().autocommit_block():
        for name, _, _ in reversed(_INDEXES):
            op.drop_index(name, table_name="jobs", postgresql_concurrently=True, if_exists=True)
