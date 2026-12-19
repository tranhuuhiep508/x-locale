"""Track source revisions for checked CLI uploads."""

import sqlalchemy as sa

from alembic import op
from app.source_revision import SOURCE_REVISION_DDL_V1

revision = "x3d61b2c4567"
down_revision = "w2c50a1b3456"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "strings", sa.Column("source_revision", sa.BigInteger(), nullable=False, server_default="1")
    )
    for statement in SOURCE_REVISION_DDL_V1:
        op.execute(statement)


def downgrade() -> None:
    op.execute("DROP TRIGGER strings_source_revision ON strings")
    op.execute("DROP FUNCTION bump_string_source_revision()")
    op.drop_column("strings", "source_revision")
