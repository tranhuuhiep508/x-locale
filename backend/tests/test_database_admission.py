import asyncio
import time
from types import SimpleNamespace

import pytest
from anyio.to_thread import current_default_thread_limiter
from httpx import ASGITransport, AsyncClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import sessionmaker
from starlette.responses import RedirectResponse

from app import database
from app.auth import SESSION_COOKIE, create_session_token
from app.config import settings
from app.main import app
from app.models import User
from app.routers import auth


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
@pytest.mark.parametrize("endpoint", ["login", "callback"])
async def test_oidc_wait_leaves_room_for_database_requests(database_engine, monkeypatch, endpoint):
    monkeypatch.setattr(database, "SessionLocal", sessionmaker(bind=database_engine))
    monkeypatch.setattr(settings, "oidc_issuer", "https://issuer.example.test")
    monkeypatch.setattr(settings, "oidc_client_id", "test-client")
    monkeypatch.setattr(settings, "oidc_client_secret", "test-secret")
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
    monkeypatch.setattr(auth, "oauth", SimpleNamespace(_clients={"oidc": provider}, oidc=provider))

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
