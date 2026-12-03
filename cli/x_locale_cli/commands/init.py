"""``loc init`` — discover the project and write ``.x-locale/config.yaml``."""

import sys
from typing import Annotated, Any, Optional

import typer
from httpx import URL, InvalidURL
from rich.text import Text

from x_locale_cli.client import api_client, request_json
from x_locale_cli.config import API_KEY_ENV, CONFIG_FILE, environment_api_key, save_config
from x_locale_cli.console import console
from x_locale_cli.errors import XLocaleError
from x_locale_cli.models import (
    DEFAULT_API_URL,
    DEFAULT_BASE_LANGUAGE,
    DEFAULT_LAYOUT,
    DEFAULT_OUTPUT_DIR,
    DEFAULT_STAGE,
    Config,
    Layout,
    Stage,
    is_absolute_http_url,
    normalize_web_base,
    parse_layout,
)

_STAGE_CHOICES = ", ".join(item.value for item in Stage)


def init(
    api_key: Annotated[
        Optional[str],
        typer.Option(
            "-k", "--api-key",
            help=f"API key. Prompts if omitted unless {API_KEY_ENV} is set.",
        ),
    ] = None,
    api_url: Annotated[
        Optional[str],
        typer.Option("-u", "--api-url", help="x-locale server base URL"),
    ] = None,
    output_dir: Annotated[
        Optional[str],
        typer.Option("-o", "--output-dir", help="Directory for locale files"),
    ] = None,
    base_language: Annotated[
        Optional[str],
        typer.Option("--base-language", help="Base/source language; must match the project"),
    ] = None,
    layout: Annotated[
        Optional[Layout],
        typer.Option("--layout", help="Override file layout (otherwise taken from the project)"),
    ] = None,
    stage: Annotated[
        Optional[Stage],
        typer.Option("--stage", help="Default pull stage: draft or public"),
    ] = None,
    web_url: Annotated[
        Optional[str],
        typer.Option(
            "--web-url",
            help="Web app URL for review links. Omit to use the API origin.",
        ),
    ] = None,
    yes: Annotated[
        bool,
        typer.Option("-y", "--yes", help="Skip prompts and overwrite existing config"),
    ] = False,
) -> None:
    """Initialise x-locale config from the project linked to an API key.

    Run with no flags in a terminal for an interactive wizard. Flags skip the
    matching prompt; ``-y/--yes`` uses defaults and overwrites
    ``.x-locale/config.yaml`` without asking. Locales and base language come
    from the server; the base language flag must match. Layout can be overridden.
    ``web_url`` is optional; leave it unset to use the API origin for review links.
    """
    wizard = _use_wizard(
        yes=yes,
        api_key=api_key,
        api_url=api_url,
        output_dir=output_dir,
        layout=layout,
        stage=stage,
        base_language=base_language,
        web_url=web_url,
    )
    if wizard:
        console.print(
            "[bold]loc init[/bold] — connect this directory to a project",
            highlight=False,
        )

    api_url = _normalize_api_url(
        _value_or_prompt(
            api_url,
            label="API URL",
            default=DEFAULT_API_URL,
            prompt=wizard,
        )
    )
    web_url = _resolve_web_url(web_url, prompt=wizard)
    explicit_key = (api_key or "").strip()
    env_key = "" if explicit_key else environment_api_key()
    api_key = _require_api_key(explicit_key or env_key, prompt=wizard)

    console.print("Discovering project…", highlight=False)
    project = _discover_project(api_url, api_key)
    project_slug = str(project["slug"])
    project_name = str(project.get("name") or project_slug)
    project_base = project.get("base_language") or DEFAULT_BASE_LANGUAGE
    if base_language is not None and base_language != project_base:
        raise XLocaleError(
            f"Configured base language '{base_language}' does not match project base language "
            f"'{project_base}'. Run loc init with the project base language."
        )
    target_languages: list[str] = project.get("target_languages") or []
    locales = [project_base, *[lc for lc in target_languages if lc != project_base]]
    effective_layout = layout if layout is not None else parse_layout(project.get("layout", DEFAULT_LAYOUT))

    _print_discovered(
        name=project_name,
        project_slug=project_slug,
        base=project_base,
        locales=locales,
        layout=effective_layout,
    )

    output_dir = _value_or_prompt(
        output_dir,
        label="Output directory",
        default=DEFAULT_OUTPUT_DIR,
        prompt=wizard,
    ).strip() or DEFAULT_OUTPUT_DIR
    stage = _resolve_stage(stage, prompt=wizard)

    config = Config(
        api_url=api_url,
        project_slug=project_slug,
        api_key="" if env_key else api_key,
        output_dir=output_dir,
        layout=effective_layout,
        stage=stage,
        base_language=project_base,
        locales=locales,
        manifest=True,
        web_url=web_url,
    )
    _confirm_write(yes=yes)

    save_config(config)
    console.print(
        Text.assemble(("Initialized", "green"), " project=", (project_name, "bold"), f" ({project_slug})"),
        highlight=False,
    )
    console.print(
        Text(
            f"  Base: {project_base}  ·  Locales: {', '.join(locales)}"
            f"  ·  Layout: {effective_layout.value}  ·  Stage: {stage.value}"
        ),
        highlight=False,
    )
    console.print(Text.assemble("Config saved to ", (str(CONFIG_FILE), "bold")), highlight=False)


def _stdin_is_tty() -> bool:
    isatty = getattr(sys.stdin, "isatty", None)
    return bool(isatty()) if callable(isatty) else False


def _use_wizard(
    *,
    yes: bool,
    api_key: Optional[str],
    api_url: Optional[str],
    output_dir: Optional[str],
    layout: Optional[Layout],
    stage: Optional[Stage],
    base_language: Optional[str],
    web_url: Optional[str],
) -> bool:
    """Prompt for omitted values only when `loc init` is run with no flags."""
    if yes or not _stdin_is_tty():
        return False
    return all(
        value is None
        for value in (api_key, api_url, output_dir, layout, stage, base_language, web_url)
    )


def _normalize_url(url: str, *, label: str) -> str:
    try:
        normalized = normalize_web_base(url)
        if is_absolute_http_url(normalized):
            URL(normalized)
            return normalized
    except (ValueError, InvalidURL):
        pass
    raise XLocaleError(f"{label} must be an HTTP or HTTPS URL with a host.")


def _normalize_api_url(url: str) -> str:
    if not url.strip():
        raise XLocaleError("API URL is required.")
    return _normalize_url(url, label="API URL")


def _resolve_web_url(value: Optional[str], *, prompt: bool) -> str:
    if value is None and prompt:
        console.print(
            "Web URL is optional. Leave blank to use the API origin.",
            highlight=False,
        )
        value = str(typer.prompt("Web URL", default="", show_default=False))
    return _normalize_url(value, label="Web URL") if value and value.strip() else ""


def _value_or_prompt(
    value: Optional[str],
    *,
    label: str,
    default: str,
    prompt: bool,
) -> str:
    if value is not None:
        return value
    if prompt:
        return str(typer.prompt(label, default=default))
    return default


def _require_api_key(value: Optional[str], *, prompt: bool) -> str:
    if value is not None and value.strip():
        return value.strip()
    if not prompt:
        raise XLocaleError(
            f"API key is required. Pass -k/--api-key, set {API_KEY_ENV}, "
            "or run `loc init` in a terminal."
        )
    hide_input = sys.stdin.isatty()
    while True:
        typed = str(typer.prompt("API key", hide_input=hide_input)).strip()
        if typed:
            return typed
        console.print("[red]API key cannot be empty.[/red]", highlight=False)


def _resolve_stage(value: Optional[Stage], *, prompt: bool) -> Stage:
    if value is not None:
        return value
    if not prompt:
        return DEFAULT_STAGE
    while True:
        raw = str(typer.prompt("Pull stage", default=DEFAULT_STAGE.value)).strip().lower()
        try:
            return Stage(raw)
        except ValueError:
            console.print(f"[red]Stage must be {_STAGE_CHOICES}.[/red]", highlight=False)


def _discover_project(api_url: str, api_key: str) -> dict[str, Any]:
    bootstrap = Config(api_url=api_url, api_key=api_key)
    with api_client(bootstrap) as client:
        project = request_json(client, "GET", "/api/bootstrap", action="Bootstrap")
    if not isinstance(project, dict) or not project.get("slug"):
        raise XLocaleError("Bootstrap failed: server did not return a project.")
    return project


def _print_discovered(
    *,
    name: str,
    project_slug: str,
    base: str,
    locales: list[str],
    layout: Layout,
) -> None:
    console.print(Text.assemble("Found: ", (name, "bold")), highlight=False)
    console.print(Text(f"  slug:    {project_slug}"), highlight=False)
    console.print(Text(f"  base:    {base}"), highlight=False)
    console.print(Text(f"  locales: {', '.join(locales) if locales else '—'}"), highlight=False)
    console.print(f"  layout:  {layout.value}  (from project)", highlight=False)


def _confirm_write(*, yes: bool) -> None:
    if not CONFIG_FILE.exists() or yes:
        return
    if _stdin_is_tty():
        if typer.confirm(f"{CONFIG_FILE} already exists. Overwrite?", default=False):
            return
        raise XLocaleError("Cancelled — existing config was not changed.")
    raise XLocaleError(f"{CONFIG_FILE} already exists. Re-run with --yes to overwrite.")
