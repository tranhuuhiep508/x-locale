"""OIDC user upsert and session cookie helpers."""

from __future__ import annotations

from datetime import UTC, datetime

from fastapi import Response
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session
from starlette.responses import RedirectResponse

from app.auth import SESSION_COOKIE, SESSION_TTL_HOURS, create_session_token
from app.config import settings
from app.models import User


def upsert_oidc_user(
    db: Session,
    *,
    issuer: str,
    sub: str,
    email: str,
    name: str,
    avatar: str | None,
) -> User:
    insert = pg_insert(User).values(
        email=email,
        name=name,
        avatar_url=avatar,
        oidc_issuer=issuer,
        oidc_sub=sub,
        last_login_at=datetime.now(UTC),
    )
    upsert = insert.on_conflict_do_update(
        constraint="uq_user_oidc",
        set_={
            "email": insert.excluded.email,
            "name": insert.excluded.name,
            "avatar_url": insert.excluded.avatar_url,
            "last_login_at": insert.excluded.last_login_at,
        },
    )
    user = db.scalars(upsert.returning(User), execution_options={"populate_existing": True}).one()
    db.commit()
    db.refresh(user)
    return user


def attach_session(response: Response, user: User) -> None:
    token = create_session_token(user)
    response.set_cookie(
        SESSION_COOKIE,
        token,
        httponly=True,
        samesite="lax",
        secure=settings.cookies_secure,
        max_age=SESSION_TTL_HOURS * 3600,
        path="/",
    )


def login_redirect(user: User) -> RedirectResponse:
    response = RedirectResponse(url="/", status_code=302)
    attach_session(response, user)
    return response


def clear_session(response: Response) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/")
