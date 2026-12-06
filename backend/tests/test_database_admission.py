import asyncio
import time
from threading import Barrier, Event
from types import SimpleNamespace

import pytest
from anyio.to_thread import current_default_thread_limiter
from httpx import ASGITransport, AsyncClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from starlette.responses import RedirectResponse

from app import database
from app.auth import SESSION_COOKIE, create_session_token, decode_session_token
from app.config import settings
from app.main import app
from app.models import User
from app.routers import auth


def configure_oidc(monkeypatch, provider):
    monkeypatch.setattr(settings, "oidc_issuer", "https://issuer.example.test")
    monkeypatch.setattr(settings, "oidc_client_id", "test-client")
    monkeypatch.setattr(settings, "oidc_client_secret", "test-secret")
    monkeypatch.setattr(auth, "oauth", SimpleNamespace(_clients={"oidc": provider}, oidc=provider))


@pytest.mark.asyncio
async def test_burst_leaves_threads_available_for_requests_holding_connections(
    database_engine, monkeypatch
):
    tiny = create_engine(database_engine.url, pool_size=1, max_overflow=0, pool_timeout=0.5)
    sessions = sessionmaker(bind=tiny, autoflush=False)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(settings, "auth_dev_bypass", True)

    limiter = current_default_thread_limiter()
    original_tokens = limiter.total_tokens
    limiter.total_tokens = 4
    try:
        transport = ASGITransport(app=app, raise_app_exceptions=False)
        async with AsyncClient(transport=transport, base_url="http://testserver") as client:
            project = await client.post(
                "/api/projects",
                json={"name": "Burst test", "base_language": "vi", "target_languages": ["en"]},
            )
            assert project.status_code == 201, project.text
            with sessions() as db:
                token = create_session_token(db.scalars(select(User)).one())
            monkeypatch.setattr(settings, "auth_dev_bypass", False)
            client.cookies.set(SESSION_COOKIE, token)

            @event.listens_for(tiny, "before_cursor_execute")
            def delay_auth_query(conn, cursor, statement, parameters, context, executemany):
                if "FROM users" in statement:
                    time.sleep(0.05)

            url = f"/api/projects/{project.json()['id']}"
            responses = await asyncio.gather(*(client.get(url) for _ in range(8)))
            assert [response.status_code for response in responses] == [200] * 8
    finally:
        limiter.total_tokens = original_tokens
        tiny.dispose()


@pytest.mark.asyncio
async def test_request_cancellation_keeps_session_open_until_sync_work_finishes(monkeypatch):
    loop = asyncio.get_running_loop()
    entered, closed = asyncio.Event(), asyncio.Event()
    release = Event()
    closed_during_execute = []

    class BlockingSession:
        info = {}

        def execute(self, statement):
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(5), "test did not resume database work"
            closed_during_execute.append(closed.is_set())

        def get_bind(self):
            return None

        def close(self):
            loop.call_soon_threadsafe(closed.set)

    monkeypatch.setattr(database, "SessionLocal", BlockingSession)
    monkeypatch.setattr(current_default_thread_limiter(), "total_tokens", 1)

    async def wait_for_queued_request():
        while not database._request_limiter.get().statistics().tasks_waiting:
            await asyncio.sleep(0.01)

    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://testserver"
    ) as client:
        request = asyncio.create_task(client.get("/healthcheck/readiness"))
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            queued = asyncio.create_task(client.get("/healthcheck/readiness"))
            try:
                await asyncio.wait_for(wait_for_queued_request(), timeout=5)
            finally:
                queued.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(queued, timeout=5)
            request.cancel()
            done, _ = await asyncio.wait([request], timeout=0.1)
            assert not done, "request cancelled before synchronizing with its worker"
            assert not closed.is_set()
        finally:
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(request, timeout=5)
        await asyncio.wait_for(closed.wait(), timeout=5)
    assert closed_during_execute == [False]


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["login", "callback"])
async def test_oidc_wait_leaves_room_for_database_requests(database_engine, monkeypatch, endpoint):
    monkeypatch.setattr(database, "SessionLocal", sessionmaker(bind=database_engine))
    entered, release = asyncio.Event(), asyncio.Event()

    async def provider_call(*args, **kwargs):
        entered.set()
        await release.wait()
        if endpoint == "login":
            return RedirectResponse("/oidc", status_code=302)
        return {"userinfo": {"sub": "oidc-test-user", "email": "oidc@example.test"}}

    provider = SimpleNamespace(
        authorize_redirect=provider_call, authorize_access_token=provider_call
    )
    configure_oidc(monkeypatch, provider)

    limiter = current_default_thread_limiter()
    original_tokens = limiter.total_tokens
    limiter.total_tokens = 1
    try:
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://testserver"
        ) as client:
            sign_in = asyncio.create_task(client.get(f"/api/auth/{endpoint}"))
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                ready = await asyncio.wait_for(client.get("/healthcheck/readiness"), timeout=5)
                assert ready.status_code == 200
            finally:
                release.set()
                response = await asyncio.wait_for(sign_in, timeout=5)
            assert response.status_code == 302
    finally:
        limiter.total_tokens = original_tokens


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["login", "callback"])
async def test_concurrent_first_sign_ins_share_one_account(database_engine, monkeypatch, endpoint):
    sessions = sessionmaker(bind=database_engine, autoflush=False)
    monkeypatch.setattr(database, "SessionLocal", sessions)
    monkeypatch.setattr(settings, "auth_dev_bypass", True)
    if endpoint == "callback":

        async def provider_call(*args, **kwargs):
            return {"userinfo": {"sub": "oidc-test-user", "email": "oidc@example.test"}}

        configure_oidc(monkeypatch, SimpleNamespace(authorize_access_token=provider_call))

    concurrent_inserts = Barrier(2, timeout=5)

    def synchronize_inserts(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("INSERT INTO users"):
            concurrent_inserts.wait()

    event.listen(database_engine, "before_cursor_execute", synchronize_inserts)
    try:
        transport = ASGITransport(app=app, raise_app_exceptions=False)
        async with AsyncClient(transport=transport, base_url="http://testserver") as client:
            url = f"/api/auth/{endpoint}"
            responses = await asyncio.gather(client.get(url), client.get(url))
        assert [response.status_code for response in responses] == [302, 302]
        with sessions() as db:
            user = db.scalars(select(User)).one()
            assert [
                decode_session_token(response.cookies[SESSION_COOKIE])["sub"]
                for response in responses
            ] == [str(user.id)] * 2
    finally:
        event.remove(database_engine, "before_cursor_execute", synchronize_inserts)
