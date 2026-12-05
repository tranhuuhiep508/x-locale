from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from botocore.exceptions import BotoCoreError, ClientError
from pydantic import Field, NonNegativeInt, PositiveInt, TypeAdapter
from pydantic_settings import AWSSecretsManagerSettingsSource, BaseSettings, SettingsConfigDict
from sqlalchemy.engine import make_url
from sqlalchemy.exc import ArgumentError

OpenAIReasoningEffort = Literal["none", "low", "medium", "high", "xhigh", "max"]

# Default in repo; production must override via X_LOCALE_SECRET.
INSECURE_DEFAULT_X_LOCALE_SECRET = "change-me-in-production"  # pragma: allowlist secret


def _secure_signing_secret(value: str) -> bool:
    secret = value.strip()
    return len(secret.encode("utf-8")) >= 32 and secret not in {
        INSECURE_DEFAULT_X_LOCALE_SECRET,
        "change-me",
        "REPLACE_WITH_A_LONG_RANDOM_SIGNING_SECRET",
    }


def normalize_origin(value: str) -> str | None:
    raw = value.strip()
    if not raw or raw == "*" or raw.lower() == "null":
        return None
    try:
        parsed = urlsplit(raw)
        scheme = parsed.scheme.lower()
        if scheme not in {"http", "https"}:
            return None
        if parsed.username is not None or parsed.password is not None:
            return None
        hostname = parsed.hostname
        if not hostname:
            return None
        port = parsed.port
    except ValueError:
        return None
    host = f"[{hostname.lower()}]" if ":" in hostname else hostname.lower()
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{host}"
    return f"{scheme}://{host}:{port}"


class _AWSSettingsSource(AWSSecretsManagerSettingsSource):
    def _load_env_vars(self):
        values = super()._load_env_vars()
        if not isinstance(values, dict):
            raise TypeError("Expected a JSON object")
        if "auth_dev_bypass" in values:
            raise RuntimeError(
                "Secrets Manager configuration must not set AUTH_DEV_BYPASS; "
                "configure it with environment variables only"
            )
        # The secret cannot select another secret or disable AWS-mode validation.
        values.pop("x_locale_secret_id", None)
        values.pop("secret_enable", None)
        return values


def _load_aws_settings(settings_cls: type[BaseSettings], secret_id: str) -> dict:
    try:
        return _AWSSettingsSource(settings_cls, secret_id, case_sensitive=False)()
    except BotoCoreError, ClientError, KeyError, ValueError, TypeError, AttributeError:
        raise RuntimeError(
            "Cannot load Secrets Manager configuration; check AWS credentials, region, "
            "permissions, connectivity, and JSON SecretString format"
        ) from None


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"), extra="ignore", hide_input_in_errors=True
    )

    def __init__(self, **values):
        super().__init__(**values)
        if self.secret_enable:
            try:
                require_postgres_database_url(self.database_url)
                if not make_url(self.database_url).database:
                    raise ValueError
            except ArgumentError, ValueError, SystemExit:
                raise RuntimeError(
                    "AWS configuration requires a valid Postgres DATABASE_URL"
                ) from None
            if not _secure_signing_secret(self.x_locale_secret):
                raise RuntimeError("AWS configuration requires a secure X_LOCALE_SECRET")

    @classmethod
    def settings_customise_sources(
        cls, settings_cls, init_settings, env_settings, dotenv_settings, file_secret_settings
    ):
        sources = (init_settings, env_settings, dotenv_settings)
        selector = "x_locale_secret_id"
        bootstrap = {}
        for source in reversed(sources):
            bootstrap.update(source())
        enabled = TypeAdapter(bool, config={"hide_input_in_errors": True}).validate_python(
            bootstrap.get("secret_enable", False)
        )
        secret_id = bootstrap.get(selector, "")
        if enabled and not secret_id:
            raise RuntimeError("SECRET_ENABLE=true requires X_LOCALE_SECRET_ID")

        def file_settings():
            values = file_secret_settings()
            values.pop(selector, None)
            values.pop("secret_enable", None)
            return values

        if enabled:
            return (*sources, lambda: _load_aws_settings(settings_cls, secret_id), file_settings)
        return (*sources, file_settings)

    secret_enable: bool = False
    x_locale_secret_id: str = ""
    database_url: str = ""
    db_pool_size: PositiveInt = 3
    db_max_overflow: NonNegativeInt = 4
    # Bootstrap database for CREATE/DROP. Harnesses connect here, not to postgres.
    test_database_url: str = ""
    # production makes seed-demo refuse unless --allow-production is passed.
    env: str = ""
    aws_region: str = "us-east-1"
    openai_api_key: str = ""
    openai_model: str = "gpt-6-luna"
    openai_base_url: str = ""
    openai_timeout_seconds: PositiveInt = 60
    openai_max_output_tokens: PositiveInt = 16000
    openai_reasoning_effort: OpenAIReasoningEffort = "none"
    ai_translate_batch_size: PositiveInt = 20
    ai_translate_max_workers: PositiveInt = 5
    ai_shutdown_timeout_seconds: NonNegativeInt = 5
    # Deterministic AI translations for E2E / local dev (no model calls).
    ai_translate_stub: bool = False
    ai_translate_stub_delay_ms: int = 0
    x_locale_secret: str = INSECURE_DEFAULT_X_LOCALE_SECRET
    x_locale_demo_api_key: str = "demo-local-key"
    default_base_language: str = "vi"

    # Built frontend directory (e.g. static/). When present, FastAPI serves the SPA from the same origin.
    static_dir: str = ""

    # OIDC
    oidc_issuer: str = "https://login.microsoftonline.com/common/v2.0"
    oidc_client_id: str = ""
    oidc_client_secret: str = ""
    oidc_scopes: str = "openid email profile"
    # A bundled frontend uses the backend port; Vite development uses its own port.
    oidc_redirect_url: str = Field(
        default_factory=lambda data: (
            "http://localhost:8000/api/auth/callback"
            if data["static_dir"].strip()
            else "http://localhost:5173/api/auth/callback"
        )
    )
    auth_dev_bypass: bool = False
    session_cookie_secure: bool = False

    # Imports with more values, and undos with more activities, run as a background
    # job when the client sends `Prefer: respond-async`.
    import_async_threshold: int = 5000
    job_shutdown_timeout_seconds: NonNegativeInt = 15
    job_retention_days: NonNegativeInt = 30

    # Optional retention for append-only activity log (0 = keep forever)
    activity_retention_days: int = 90

    # Optional. Set only when the frontend runs on a different origin (not needed with Vite /api proxy).
    cors_origins: str = ""

    @property
    def cors_origin_list(self) -> list[str]:
        origins: list[str] = []
        for raw in self.cors_origins.split(","):
            entry = raw.strip()
            if not entry:
                continue
            normalized = normalize_origin(entry)
            origins.append(normalized if normalized is not None else entry)
        return list(dict.fromkeys(origins))

    @property
    def static_directory(self) -> Path | None:
        if not self.static_dir.strip():
            return None
        path = Path(self.static_dir)
        return path if path.is_dir() else None

    @property
    def oidc_configured(self) -> bool:
        return bool(self.oidc_issuer and self.oidc_client_id and self.oidc_client_secret)

    @property
    def dev_bypass_active(self) -> bool:
        """Mint Dev User only when bypass is on and OIDC is not configured."""
        return self.auth_dev_bypass and not self.oidc_configured

    @property
    def cookies_secure(self) -> bool:
        if self.session_cookie_secure:
            return True
        return self.oidc_redirect_url.strip().lower().startswith("https://")

    def validate_for_runtime(self) -> None:
        """Refuse boot with unsafe CORS settings or insecure production-like defaults."""
        if any(origin == "*" or origin.lower() == "null" for origin in self.cors_origin_list):
            raise RuntimeError(
                "CORS_ORIGINS must not contain '*' or 'null' when credentialed requests are enabled"
            )
        if self.dev_bypass_active:
            return
        if not _secure_signing_secret(self.x_locale_secret):
            raise RuntimeError(
                "X_LOCALE_SECRET must be set to a random value of at least 32 bytes when "
                "AUTH_DEV_BYPASS is false or OIDC is configured"
            )


def require_postgres_database_url(url: str | None) -> str:
    """Exit unless url is a Postgres URL.

    The API app, seed-demo, and Alembic call this before they touch the database.
    The loc client does not use DATABASE_URL and does not call this.
    """
    value = (url or "").strip()
    lowered = value.lower()
    if lowered.startswith(("postgresql://", "postgresql+", "postgres://", "postgres+")):
        return value
    raise SystemExit(
        "A Postgres DATABASE_URL is required (postgresql:// or postgresql+psycopg://)."
    )


settings = Settings()
