import time
from logging.config import fileConfig

from sqlalchemy import engine_from_config, pool, text
from sqlalchemy.exc import SQLAlchemyError

from alembic import context
from app import models  # noqa: F401 — register all models on Base.metadata
from app.config import require_postgres_database_url, settings
from app.database import Base

require_postgres_database_url(settings.database_url)

config = context.config


def _configure_url() -> None:
    # ConfigParser interpolates %. %% keeps a socket host (%2F) and encoded passwords.
    config.set_main_option("sqlalchemy.url", settings.database_url.replace("%", "%%"))


if config.config_file_name is not None:
    fileConfig(config.config_file_name, disable_existing_loggers=False)

target_metadata = Base.metadata


def run_migrations_offline() -> None:
    _configure_url()
    url = config.get_main_option("sqlalchemy.url")
    context.configure(
        url=url,
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        compare_type=True,
    )
    with context.begin_transaction():
        context.run_migrations()


ALEMBIC_LOCK_KEY = "x-locale:alembic"


def run_migrations_online() -> None:
    _configure_url()
    connectable = engine_from_config(
        config.get_section(config.config_ini_section, {}),
        prefix="sqlalchemy.",
        poolclass=pool.NullPool,
    )
    with connectable.connect().execution_options(isolation_level="AUTOCOMMIT") as connection:
        # Concurrent index builds can wait on virtual transactions, including migration
        # waiters. Poll for the session lock so waiters leave no transaction open.
        while not connection.scalar(
            text("SELECT pg_try_advisory_lock(hashtext(:lock_key))"),
            {"lock_key": ALEMBIC_LOCK_KEY},
        ):
            time.sleep(0.1)
        connection.commit()
        connection.execution_options(isolation_level=connection.default_isolation_level)
        try:
            context.configure(
                connection=connection,
                target_metadata=target_metadata,
                compare_type=True,
            )
            with context.begin_transaction():
                context.run_migrations()
        finally:
            if not connection.invalidated:
                try:
                    connection.rollback()
                    connection.execute(
                        text("SELECT pg_advisory_unlock(hashtext(:lock_key))"),
                        {"lock_key": ALEMBIC_LOCK_KEY},
                    )
                    connection.commit()
                except SQLAlchemyError:
                    pass


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
