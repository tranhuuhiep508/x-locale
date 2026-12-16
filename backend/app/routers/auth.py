"""OIDC auth routes + session management."""

from __future__ import annotations

import logging
import uuid
from typing import Annotated

import httpx
from authlib.integrations.starlette_client import OAuth
from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool
from starlette.responses import RedirectResponse

from app.auth import SESSION_COOKIE, CurrentUser, decode_session_token, get_or_create_dev_user
from app.config import settings
from app.database import DbSession, admit_db_request, get_db, request_session
from app.models import User
from app.oidc import OidcProfile, OidcProfileError, map_oidc_profile, oidc_iss_claims_options
from app.schemas import UserOut
from app.services.auth import clear_session, login_redirect, upsert_oidc_user

router = APIRouter(prefix="/auth", tags=["auth"])

oauth = OAuth()
logger = logging.getLogger(__name__)


def _configure_oauth() -> None:
    if settings.oidc_configured and "oidc" not in oauth._clients:
        oauth.register(
            name="oidc",
            client_id=settings.oidc_client_id,
            client_secret=settings.oidc_client_secret,
            server_metadata_url=(
                f"{settings.oidc_issuer.rstrip('/')}/.well-known/openid-configuration"
            ),
            client_kwargs={
                "scope": settings.oidc_scopes,
                "token_endpoint_auth_method": "client_secret_post",
            },
        )


def _dev_login() -> RedirectResponse:
    with request_session() as db:
        user = get_or_create_dev_user(db)
        db.commit()
        return login_redirect(user)


@router.get("/login")
async def login(request: Request):
    if settings.dev_bypass_active:
        async with admit_db_request(request):
            return await run_in_threadpool(_dev_login)

    if not settings.oidc_configured:
        raise HTTPException(status_code=503, detail="OIDC is not configured")

    _configure_oauth()
    redirect_uri = settings.oidc_redirect_url
    return await oauth.oidc.authorize_redirect(request, redirect_uri)


async def _oidc_profile(request: Request) -> OidcProfile:
    if not settings.oidc_configured:
        raise HTTPException(status_code=503, detail="OIDC is not configured")

    _configure_oauth()
    try:
        token = await oauth.oidc.authorize_access_token(
            request,
            claims_options=oidc_iss_claims_options(settings.oidc_issuer),
        )
    except Exception as exc:
        logger.exception("OIDC callback failed")
        raise HTTPException(status_code=400, detail="OIDC callback failed") from exc

    userinfo = token.get("userinfo")
    if not userinfo:
        async with httpx.AsyncClient() as client:
            meta = await oauth.oidc.load_server_metadata()
            resp = await client.get(
                meta["userinfo_endpoint"],
                headers={"Authorization": f"Bearer {token['access_token']}"},
            )
            resp.raise_for_status()
            userinfo = resp.json()

    try:
        return map_oidc_profile(userinfo, configured_issuer=settings.oidc_issuer)
    except OidcProfileError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.get("/callback")
def callback(profile: Annotated[OidcProfile, Depends(_oidc_profile)], db: DbSession):
    user = upsert_oidc_user(
        db,
        issuer=profile.issuer,
        sub=profile.sub,
        email=profile.email,
        name=profile.name,
        avatar=profile.avatar,
    )
    return login_redirect(user)


@router.post("/logout")
def logout(
    response: Response,
    db: Annotated[Session, Depends(get_db)],
    x_locale_session: Annotated[str | None, Cookie(alias=SESSION_COOKIE)] = None,
) -> dict[str, str]:
    if x_locale_session:
        try:
            payload = decode_session_token(x_locale_session)
            user = db.query(User).filter(User.id == uuid.UUID(payload["sub"])).first()
            if user is not None:
                user.token_version = int(user.token_version or 0) + 1
                db.commit()
        except HTTPException:
            pass
    clear_session(response)
    return {"status": "ok"}


@router.get("/me", response_model=UserOut)
def me(user: CurrentUser) -> User:
    return user
