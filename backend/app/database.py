import asyncio
import logging
from collections.abc import AsyncIterator, Generator
from contextlib import asynccontextmanager, contextmanager
from typing import Annotated

from anyio import CapacityLimiter
from anyio.lowlevel import RunVar
from anyio.to_thread import current_default_thread_limiter
from fastapi import Depends, Request
from sqlalchemy import create_engine, event, func, update
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker
from sqlalchemy.pool import NullPool
from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import require_postgres_database_url, settings

logger = logging.getLogger(__name__)

require_postgres_database_url(settings.database_url)
engine = create_engine(
    settings.database_url,
    pool_pre_ping=True,
    pool_size=settings.db_pool_size,
    max_overflow=settings.db_max_overflow,
)
# Job ownership sits idle during AI calls; keep it off the request pool.
job_lock_engine = create_engine(settings.database_url, poolclass=NullPool, pool_pre_ping=True)
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)
_request_limiter = RunVar[CapacityLimiter]("database_request_limiter")
_DB_REQUEST_ADMITTED = "xlocale.database_request_admitted"


class Base(DeclarativeBase):
    pass


class DatabaseRequestMiddleware:
    """Keep request session cleanup with its worker when Uvicorn cancels HTTP tasks."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request = asyncio.create_task(self.app(scope, receive, send))
        try:
            await asyncio.shield(request)
        except asyncio.CancelledError:
            # Cancellation can leave an AnyIO worker running while FastAPI closes its session.
            # Keep admitted requests together and cancel those still waiting for admission.
            if not scope.get(_DB_REQUEST_ADMITTED):
                request.cancel()
            while not request.done():
                try:
                    await asyncio.shield(request)
                except asyncio.CancelledError:
                    continue
            if not request.cancelled():
                request.result()
            raise


@asynccontextmanager
async def admit_db_request(request: Request) -> AsyncIterator[None]:
    # A request can hold a connection between synchronous dependencies. Limit requests
    # before they enter the thread pool so checkout waiters leave room for those holders.
    # Use the thread budget so requests that release connections during AI can still run.
    thread_slots = current_default_thread_limiter().total_tokens
    limiter = _request_limiter.get(None)
    if limiter is None:
        limiter = CapacityLimiter(thread_slots)
        _request_limiter.set(limiter)
    elif limiter.total_tokens != thread_slots:
        limiter.total_tokens = thread_slots
    async with limiter:
        request.scope[_DB_REQUEST_ADMITTED] = True
        try:
            yield
        finally:
            request.scope.pop(_DB_REQUEST_ADMITTED, None)


async def _admit_db_request(request: Request) -> AsyncIterator[None]:
    async with admit_db_request(request):
        yield


@contextmanager
def request_session() -> Generator[Session]:
    db = SessionLocal()
    try:
        yield db
    finally:
        usage = db.info.get("api_key_usage")
        bind = db.get_bind()
        db.close()
        if usage is not None:
            from app.models import ApiKey

            key_id, used_at = usage
            try:
                # Release the content connection before persisting usage in its own transaction.
                with Session(bind=bind) as usage_db:
                    usage_db.execute(
                        update(ApiKey)
                        .where(ApiKey.id == key_id, ApiKey.revoked_at.is_(None))
                        .values(last_used_at=func.greatest(ApiKey.last_used_at, used_at))
                    )
                    usage_db.commit()
            except Exception:
                logger.warning(
                    "Failed to persist API key last_used_at for %s", key_id, exc_info=True
                )


def get_db(_admission: Annotated[None, Depends(_admit_db_request)] = None) -> Generator[Session]:
    with request_session() as db:
        yield db


DbSession = Annotated[Session, Depends(get_db)]


def register_activity_listener() -> None:
    """Register the before_flush activity capture listener (idempotent)."""
    from app.activity import capture_activities

    if getattr(register_activity_listener, "_registered", False):
        return
    event.listen(Session, "before_flush", capture_activities)
    register_activity_listener._registered = True  # type: ignore[attr-defined]
