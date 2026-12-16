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
    # A concurrent build waits on older snapshots and can deadlock with a prior
    # release's migrator waiting for our advisory lock inside a transaction.
    for name, column, predicate in _INDEXES:
        if not op.get_context().as_sql:
            valid = op.get_bind().scalar(
                sa.text("SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(:name)"),
                {"name": name},
            )
            # An interrupted build from an earlier draft may have left an invalid index.
            if valid is False:
                op.drop_index(name, table_name="jobs")
        op.create_index(
            name,
            "jobs",
            [column],
            postgresql_where=sa.text(predicate),
            if_not_exists=True,
        )


def downgrade() -> None:
    for name, _, _ in reversed(_INDEXES):
        op.drop_index(name, table_name="jobs", if_exists=True)
