"""PostgreSQL DDL shared by Alembic x3d61b2c4567 and metadata-created databases.

Keep this version immutable. The trigger covers editor writes, bulk SQL and undo,
without invalidating a source review when a translator edits a target locale.
"""

SOURCE_REVISION_DDL_V1 = (
    """
    CREATE OR REPLACE FUNCTION bump_string_source_revision() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
        NEW.source_revision := OLD.source_revision + 1;
        RETURN NEW;
    END;
    $$
    """,
    """
    CREATE TRIGGER strings_source_revision
    BEFORE UPDATE OF source_text, key, module_id, pending_delete, deleted_at ON strings
    FOR EACH ROW WHEN (
        OLD.source_text COLLATE "C" IS DISTINCT FROM NEW.source_text COLLATE "C"
        OR OLD.key IS DISTINCT FROM NEW.key
        OR OLD.module_id IS DISTINCT FROM NEW.module_id
        OR OLD.pending_delete IS DISTINCT FROM NEW.pending_delete
        OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
    )
    EXECUTE FUNCTION bump_string_source_revision()
    """,
)
