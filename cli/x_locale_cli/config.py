"""Load, save, and override ``.x-locale/config.yaml``."""

from __future__ import annotations

import os
from collections.abc import Hashable
from dataclasses import replace
from pathlib import Path

import yaml

from x_locale_cli.client import normalize_http_url
from x_locale_cli.errors import XLocaleError
from x_locale_cli.io import _atomic_write_text
from x_locale_cli.models import Config, Layout, Stage, parse_locales
from x_locale_cli.validation import validate_locale_selection

CONFIG_DIR = Path(".x-locale")
CONFIG_FILE = CONFIG_DIR / "config.yaml"
API_KEY_ENV = "X_LOCALE_API_KEY"
_MERGE_KEY = object()


class _DuplicateConfigKey(yaml.constructor.ConstructorError):
    pass


class _ConfigLoader(yaml.SafeLoader):
    def __init__(self, stream: str) -> None:
        super().__init__(stream)
        self._checked_mappings: set[yaml.MappingNode] = set()

    def flatten_mapping(self, node: yaml.MappingNode) -> None:
        # Check explicit keys before applying merge defaults. An alias can reuse a
        # mapping that has already been flattened.
        if node not in self._checked_mappings:
            self._checked_mappings.add(node)
            keys: set[Hashable] = set()
            for key_node, _ in node.value:
                if key_node.tag == "tag:yaml.org,2002:merge":
                    key = _MERGE_KEY
                elif key_node.tag == "tag:yaml.org,2002:value":
                    key = key_node.value
                else:
                    key = self.construct_object(key_node)
                if not isinstance(key, Hashable):
                    continue
                if key in keys:
                    raise _DuplicateConfigKey(problem_mark=key_node.start_mark)
                keys.add(key)
        super().flatten_mapping(node)


def environment_api_key() -> str:
    return os.environ.get(API_KEY_ENV, "").strip()


def validate_api_key(key: str, *, source: str) -> None:
    if any(not 32 <= ord(char) <= 126 for char in key):
        raise XLocaleError(f"{source} must contain only printable ASCII characters.")


def load_config(path: Path = CONFIG_FILE) -> Config:
    try:
        data = yaml.load(path.read_text(encoding="utf-8"), Loader=_ConfigLoader)
    except FileNotFoundError as exc:
        raise XLocaleError("No config found. Run `loc init` first.") from exc
    except (OSError, UnicodeError) as exc:
        raise XLocaleError(f"Could not read config {path}: {exc}") from exc
    except (yaml.YAMLError, ValueError, LookupError, AttributeError, RecursionError) as exc:
        mark = getattr(exc, "problem_mark", None)
        location = f" (line {mark.line + 1}, column {mark.column + 1})" if mark else ""
        problem = "Duplicate YAML key" if isinstance(exc, _DuplicateConfigKey) else "Invalid YAML"
        raise XLocaleError(f"{problem} in {path}{location}.") from exc
    if not isinstance(data, dict):
        raise XLocaleError(f"Expected a YAML mapping in {path}.")

    try:
        config = Config.from_dict(data)
        api_url = normalize_http_url(config.api_url, label="api_url")
        api_key = config.api_key or environment_api_key()
        validate_api_key(api_key, source="api_key" if config.api_key else API_KEY_ENV)
    except XLocaleError as exc:
        raise XLocaleError(f"Invalid config {path}: {exc}") from exc
    return replace(config, api_url=api_url, api_key=api_key)


def save_config(config: Config, path: Path = CONFIG_FILE) -> None:
    text = yaml.safe_dump(config.to_dict(), sort_keys=False)
    try:
        _atomic_write_text(path, text, file_mode=0o600)
    except OSError as exc:
        raise XLocaleError(f"Could not save config {path}: {exc}") from exc


def require_project_ref(config: Config) -> str:
    if not config.project_ref:
        raise XLocaleError("project_slug missing from config. Run `loc init` first.")
    return config.project_ref


def runtime_config(
    *,
    output_dir: str | None = None,
    layout: Layout | None = None,
    stage: Stage | None = None,
    locales: str | None = None,
) -> Config:
    """Config file plus the shared per-command override flags."""
    config = load_config().with_overrides(
        output_dir=output_dir,
        layout=layout,
        stage=stage,
        locales=parse_locales(locales),
    )
    validate_locale_selection(config.locales)
    return config
