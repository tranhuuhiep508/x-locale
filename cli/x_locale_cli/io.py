"""JSON and locale-file helpers (flat and modular layouts)."""

from __future__ import annotations

import errno
import json
import os
import stat
from collections import Counter
from contextlib import suppress
from dataclasses import dataclass
from functools import cache, partial
from pathlib import Path
from typing import Any
from uuid import uuid4

from x_locale_cli.errors import XLocaleError
from x_locale_cli.limits import KEY_MAX_LENGTH, MODULE_SLUG_MAX_LENGTH
from x_locale_cli.models import (
    DEFAULT_BASE_LANGUAGE,
    UNASSIGNED_SLUG,
    Config,
    Layout,
    PulledFileReport,
)
from x_locale_cli.validation import ValidatedExport, validate_locale_selection


def _without_trailing_commas(text: str) -> str:
    """Accept trailing separators without touching quoted text or error positions."""
    characters = list(text)
    quoted = False
    escaped = False
    for index, char in enumerate(text):
        if quoted:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
        elif char == '"':
            quoted = True
        elif char == ",":
            following = index + 1
            while following < len(text) and text[following] in " \t\r\n":
                following += 1
            if following < len(text) and text[following] in "}]":
                characters[index] = " "
    return "".join(characters)


def _value_preview(value: str, width: int = 40) -> str:
    """Quoted preview. The length sits outside the quotes when the value is cut.

    Matches backend app.helpers.key_preview.
    """
    if len(value) <= width:
        return repr(value)
    return f"{value[:width]!r}… ({len(value)} chars)"


def load_json_file(path: Path) -> Any:
    """Load JSON from *path*, tolerating trailing commas from common formatters."""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (UnicodeDecodeError, OSError) as exc:
        raise XLocaleError(f"Could not read JSON in {path}: {exc}") from exc
    try:
        return json.loads(_without_trailing_commas(text))
    except json.JSONDecodeError as exc:
        raise XLocaleError(
            f"Invalid JSON in {path}: {exc.msg} (line {exc.lineno}, column {exc.colno})"
        ) from exc
    except (ValueError, RecursionError) as exc:
        raise XLocaleError(f"Invalid JSON in {path}: {exc}") from exc


def parse_locale_json(data: dict[str, Any]) -> dict[str, str]:
    """Validate that all values are strings and return the same dict typed."""
    strings: dict[str, str] = {}
    for key, value in data.items():
        if not isinstance(value, str):
            raise XLocaleError(
                f"Locale JSON requires string values; got {type(value).__name__} for key {key!r}"
            )
        if len(key) > KEY_MAX_LENGTH:
            raise XLocaleError(
                f"key {_value_preview(key)} must be at most {KEY_MAX_LENGTH} characters"
            )
        strings[key] = value
    return strings


def locale_json_from_strings(strings: dict[str, str]) -> dict[str, str]:
    """Return a sorted copy of *strings* suitable for writing to disk."""
    return dict(sorted(strings.items()))


def scoped_key(module_slug: str, key: str) -> str:
    """Label a modular string as ``module/key`` (folder + JSON key)."""
    return f"{module_slug}/{key}"


def string_map(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        return {}
    return {k: v for k, v in value.items() if isinstance(v, str)}


def diff_locale_maps(
    old: dict[str, str], new: dict[str, str]
) -> tuple[list[str], list[str], list[str]]:
    added = sorted(set(new) - set(old))
    updated = sorted(k for k in set(new) & set(old) if old[k] != new[k])
    removed = sorted(set(old) - set(new))
    return added, updated, removed


def default_source_file(config: Config) -> Path:
    return config.output_path / f"{config.base_language}.json"


def resolve_push_source(config: Config, source_file: Path | None) -> Path:
    """Resolve and validate the source file path for a flat-layout push."""
    base_language = config.base_language or DEFAULT_BASE_LANGUAGE
    default_path = default_source_file(config)
    path = default_path if source_file is None else source_file
    info = _stat_locale_source(path)

    if info is not None and stat.S_ISDIR(info.st_mode):
        raise XLocaleError(
            f"Expected a JSON file, got directory '{path}'. "
            f"Run `loc push` without arguments to push {default_path}"
        )

    if path.suffix.lower() != ".json":
        raise XLocaleError(f"Expected a JSON file, got '{path}'")

    if path.stem != base_language:
        raise XLocaleError(
            f"Cannot push translation file '{path.name}'. "
            f"Push only accepts the base language file ({base_language}.json). "
            f"Run `loc push` without arguments to use {default_path}"
        )

    if info is None:
        raise XLocaleError(f"File not found: {path}")

    return path


def _stat_locale_source(path: Path) -> os.stat_result | None:
    try:
        return path.stat()
    except (FileNotFoundError, NotADirectoryError):
        return None
    except OSError as exc:
        raise XLocaleError(f"Could not inspect locale source {path}: {exc}") from exc


def scan_modular_base(output_dir: Path, base_language: str) -> dict[str, dict[str, str]]:
    """Scan *output_dir* for ``{module}/{base_language}.json`` files.

    Returns ``{module_slug: {key: value}}`` for every module directory that
    contains a base-language file. Directories whose names start with ``_``
    or ``.`` are skipped (e.g. ``_unassigned``, ``.x-locale``).
    """
    modules: dict[str, dict[str, str]] = {}
    try:
        children = sorted(output_dir.iterdir())
    except (FileNotFoundError, NotADirectoryError):
        return modules
    except OSError as exc:
        raise XLocaleError(f"Could not list locale directory {output_dir}: {exc}") from exc
    for subdir in children:
        if subdir.name.lower() == "manifest.json" or subdir.name.startswith(("_", ".")):
            continue
        directory = _stat_locale_source(subdir)
        if directory is None or not stat.S_ISDIR(directory.st_mode):
            continue
        base_file = subdir / f"{base_language}.json"
        if _stat_locale_source(base_file) is None:
            continue
        if len(subdir.name) > MODULE_SLUG_MAX_LENGTH:
            raise XLocaleError(
                f"module slug {_value_preview(subdir.name)} "
                f"in {subdir} must be at most {MODULE_SLUG_MAX_LENGTH} characters"
            )
        data = load_json_file(base_file)
        if not isinstance(data, dict):
            raise XLocaleError(f"Locale JSON in {base_file} must be a top-level object")
        try:
            modules[subdir.name] = parse_locale_json(data)
        except XLocaleError as exc:
            raise XLocaleError(f"Invalid locale file {base_file}: {exc}") from exc
    return modules


def load_unassigned_base(output_dir: Path, base_language: str) -> dict[str, str]:
    """Load ``_unassigned/{base_language}.json`` if present."""
    path = output_dir / UNASSIGNED_SLUG / f"{base_language}.json"
    if _stat_locale_source(path) is None:
        return {}
    data = load_json_file(path)
    if not isinstance(data, dict):
        raise XLocaleError(f"Locale JSON in {path} must be a top-level object")
    try:
        return parse_locale_json(data)
    except XLocaleError as exc:
        raise XLocaleError(f"Invalid locale file {path}: {exc}") from exc


def collect_modular_local_keys(output_dir: Path, base_language: str) -> dict[str, str]:
    """Local base-language strings keyed as ``module/key`` (includes ``_unassigned``)."""
    result: dict[str, str] = {}
    for slug, strings in scan_modular_base(output_dir, base_language).items():
        for key, value in strings.items():
            result[scoped_key(slug, key)] = value
    for key, value in load_unassigned_base(output_dir, base_language).items():
        result[scoped_key(UNASSIGNED_SLUG, key)] = value
    return result


def collect_modular_remote_keys(export: dict[str, Any], base_language: str) -> dict[str, str]:
    """Remote base-language strings keyed as ``module/key`` from a modular export."""
    result: dict[str, str] = {}
    modules = export.get("modules") or {}
    if isinstance(modules, dict):
        for slug, locale_map in modules.items():
            if not isinstance(locale_map, dict):
                continue
            for key, value in string_map(locale_map.get(base_language)).items():
                result[scoped_key(str(slug), key)] = value
    unassigned = export.get("unassigned") or {}
    if isinstance(unassigned, dict):
        for key, value in string_map(unassigned.get(base_language)).items():
            result[scoped_key(UNASSIGNED_SLUG, key)] = value
    return result


def build_modular_push_body(
    modules: dict[str, dict[str, str]],
    base_language: str,
) -> dict[str, dict[str, dict[str, dict[str, str]]]]:
    """Build ``{ modules: { slug: { locale: { key: value } } } }`` for CLI push."""
    return {"modules": {slug: {base_language: strings} for slug, strings in modules.items()}}


def resolve_under_output(output_dir: Path, *parts: str, follow_leaf: bool = True) -> Path:
    """Resolve a path within output_dir, retaining the last entry for unlinking."""
    for part in parts:
        if not part or part in (".", "..") or "/" in part or "\\" in part:
            raise XLocaleError(f"Unsafe path segment: {part!r}")
    try:
        root = output_dir.resolve()
        candidate = root.joinpath(*parts)
        target = candidate.resolve() if follow_leaf else candidate.parent.resolve() / candidate.name
    except RuntimeError as exc:
        raise XLocaleError(f"Could not inspect locale source {output_dir.joinpath(*parts)}: {exc}") from exc
    try:
        target.relative_to(root)
    except ValueError as exc:
        raise XLocaleError(f"Refusing to write outside {root}: {target}") from exc
    _stat_locale_source(target if follow_leaf else target.parent)
    return target


def _atomic_write_text(path: Path, text: str, *, file_mode: int | None = None) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    opener = partial(os.open, mode=file_mode) if file_mode is not None else None
    try:
        # Exclusive creation gives each writer its own temporary file.
        with open(
            path.parent / f".{uuid4().hex}.tmp", mode="x", encoding="utf-8", opener=opener
        ) as stream:
            temporary = Path(stream.name)
            if file_mode is not None:
                temporary.chmod(file_mode)
            stream.write(text)
            stream.flush()
            if file_mode is None:
                with suppress(OSError):
                    if not path.is_symlink():
                        temporary.chmod(stat.S_IMODE(path.stat().st_mode))
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            # Cleanup must not hide the original write or replacement error.
            with suppress(OSError):
                temporary.unlink(missing_ok=True)


def write_locale_file(path: Path, strings: dict[str, str]) -> None:
    _atomic_write_text(
        path,
        json.dumps(locale_json_from_strings(strings), ensure_ascii=False, indent=2) + "\n",
    )


def _read_old_string_map(path: Path) -> dict[str, str]:
    if not path.exists():
        return {}
    try:
        existing = load_json_file(path)
    except XLocaleError:
        return {}
    if not isinstance(existing, dict):
        return {}
    return {k: v for k, v in existing.items() if isinstance(v, str)}


def write_locale_file_reported(path: Path, strings: dict[str, str]) -> PulledFileReport:
    old_strings = _read_old_string_map(path)
    new_keys, updated_keys, removed_keys = diff_locale_maps(old_strings, strings)
    write_locale_file(path, strings)
    return PulledFileReport(
        path=path,
        keys=sorted(strings),
        new_keys=new_keys,
        updated_keys=updated_keys,
        removed_keys=removed_keys,
        written=True,
    )


def _union_modular_export_locales(export: dict[str, Any]) -> list[str]:
    locales: set[str] = set()
    modules = export.get("modules")
    if isinstance(modules, dict):
        for locale_map in modules.values():
            if isinstance(locale_map, dict):
                locales.update(str(k) for k in locale_map)
    unassigned = export.get("unassigned")
    if isinstance(unassigned, dict):
        locales.update(str(k) for k in unassigned)
    manifest = export.get("manifest")
    if isinstance(manifest, dict):
        raw = manifest.get("locales")
        if isinstance(raw, list):
            locales.update(str(x) for x in raw)
    return sorted(locales)


def pull_scope_locales(config: Config, export: Any) -> list[str]:
    """Locale codes in scope ``S`` for this pull (writes and prunes).

    When ``locales`` is set, ``S`` is that list even if a code is absent from
    the export (so a removed project locale is pruned). When omitted, ``S`` is
    the locales present in the export.
    """
    allowed = config.locale_filter
    if allowed:
        return list(dict.fromkeys(allowed))
    if config.layout is Layout.modular:
        if not isinstance(export, dict):
            return []
        return _union_modular_export_locales(export)
    if not isinstance(export, dict):
        return []
    return sorted(k for k, v in export.items() if isinstance(v, dict))


def _owned_locale_paths(
    output_root: Path, layout: Layout, scope: list[str]
) -> list[tuple[Path, str]]:
    """CLI-owned locale JSON paths currently subject to prune for scope ``S``."""
    if not scope:
        return []
    if layout is Layout.flat:
        return [
            (resolve_under_output(output_root, f"{locale}.json", follow_leaf=False), locale)
            for locale in scope
        ]
    module_dirs: list[str] = []
    if _is_existing_dir(output_root):
        for child in sorted(output_root.iterdir()):
            if child.name.startswith((".", "_")) or child.name.lower() == "manifest.json":
                continue
            if _is_symlink(child) or not _is_existing_dir(child):
                continue
            module_dirs.append(child.name)
    paths: list[tuple[Path, str]] = []
    for locale in scope:
        paths.append(
            (resolve_under_output(output_root, UNASSIGNED_SLUG, f"{locale}.json", follow_leaf=False), locale)
        )
        for slug in module_dirs:
            paths.append(
                (resolve_under_output(output_root, slug, f"{locale}.json", follow_leaf=False), locale)
            )
    return paths


def _prune_empty_module_dirs(output_root: Path) -> None:
    if not output_root.is_dir():
        return
    for child in sorted(output_root.iterdir()):
        if child.is_symlink() or not child.is_dir():
            continue
        if child.name.startswith("."):
            continue
        try:
            if not any(child.iterdir()):
                child.rmdir()
        except OSError:
            continue


@dataclass
class PullApplyResult:
    reports: list[PulledFileReport]
    pruned_reports: list[PulledFileReport]
    expected_paths: set[Path]
    deleted_paths: list[Path]
    manifest_written: Path | None
    manifest_deleted: bool
    base_locale_touched: bool


@dataclass(frozen=True)
class PullPlan:
    config: Config
    output_root: Path
    writes: list[tuple[Path, dict[str, str]]]
    expected_paths: set[Path]
    prune_paths: list[Path]
    manifest_path: Path | None
    manifest: dict[str, Any] | None
    base_locale_touched: bool


def _is_existing_dir(path: Path) -> bool:
    try:
        return stat.S_ISDIR(path.stat().st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return False
        raise


def _is_symlink(path: Path) -> bool:
    try:
        return stat.S_ISLNK(path.lstat().st_mode)
    except (FileNotFoundError, NotADirectoryError):
        return False
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            return False
        raise


def _retain_links(path: Path, retained: set[Path], inspected: set[Path]) -> None:
    """Record every symlink segment needed to reach *path* or its link targets."""
    for entry in (*path.parents, path):
        if entry in inspected:
            continue
        inspected.add(entry)
        if _is_symlink(entry):
            link = entry.parent.resolve() / entry.name
            if link not in retained:
                retained.add(link)
                _retain_links(link.parent / link.readlink(), retained, inspected)


def _select_prune_paths(
    config: Config,
    output_root: Path,
    scope: list[str],
    *,
    expected: set[Path],
    unselected: frozenset[str],
    retained_entries: set[Path],
    inspected_entries: set[Path],
    manifest_delete_candidate: Path | None,
) -> tuple[list[Path], bool, Path | None]:
    """Identify stale in-scope files to unlink without breaking unselected aliases."""

    @cache
    def parent_stat(path: Path) -> os.stat_result:
        return path.stat()

    @cache
    def sibling_names(path: Path) -> Counter[str]:
        return Counter(entry.name.casefold() for entry in path.iterdir())

    @cache
    def entry_identity(path: Path) -> tuple[int, int, int, int, str] | Path | None:
        # POSIX Path compares spellings even on case-insensitive filesystems.
        # lstat identifies the link being unlinked without inspecting its target.
        try:
            entry = path.lstat()
            parent = parent_stat(path.parent)
        except (FileNotFoundError, NotADirectoryError):
            return None
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                return None
            raise
        if not entry.st_ino or not parent.st_ino:
            return path
        name = path.name.casefold()
        # Case-sensitive filesystems can have distinct hard links with the same folded name.
        if entry.st_nlink > 1 and not stat.S_ISDIR(entry.st_mode) and sibling_names(path.parent)[name] > 1:
            name = path.name
        return (parent.st_dev, parent.st_ino, entry.st_dev, entry.st_ino, name)

    try:
        owned = _owned_locale_paths(output_root, config.layout, scope)
        owned_paths = {path for path, _ in owned}
        candidates = owned_paths.copy()
        if manifest_delete_candidate is not None:
            candidates.add(manifest_delete_candidate)
        protected = expected | retained_entries
        protected_ids = {entry_identity(path) for path in protected}
        unlink_candidates = {
            path: identity
            for path in candidates - protected
            if (identity := entry_identity(path)) is not None and identity not in protected_ids
        }
        retained_target_ids = set()
        if unlink_candidates or (unselected and expected):
            written_ids = {entry_identity(path) for path in expected} - {None}
            # An unselected locale can still use a link or file that this pull would prune.
            unlink_ids = set(unlink_candidates.values())
            directories = {path.parent for path in owned_paths}
            if config.layout is Layout.modular and _is_existing_dir(output_root):
                root = output_root.resolve()
                for module_path in root.iterdir():
                    if module_path.name != UNASSIGNED_SLUG and (
                        module_path.name.startswith((".", "_")) or module_path.suffix
                    ):
                        continue
                    if not _is_symlink(module_path):
                        continue
                    with suppress(RuntimeError):  # Path.resolve() raises on loops in older Python.
                        directory = module_path.resolve()
                        # Read aliases in linked modules while leaving prune candidates in root.
                        if _is_existing_dir(directory):
                            _retain_links(module_path, retained_entries, inspected_entries)
                            directories.add(directory)
            for directory in sorted(directories):
                if not _is_existing_dir(directory):
                    continue
                # The export may contain only one locale. Compare write targets
                # with the other project files, including indirect symlinks.
                for code in unselected:
                    alias = directory / f"{code}.json"
                    with suppress(RuntimeError):  # Unrelated symlink loop on older Python.
                        target = alias.resolve()
                        if target in expected or entry_identity(target) in written_ids:
                            raise XLocaleError(f"Refusing to overwrite unselected locale {alias}")
                if not unlink_candidates:
                    continue
                for entry in directory.iterdir():
                    if (
                        entry.suffix.lower() == ".json"
                        and _is_symlink(entry)
                        and entry_identity(entry) not in unlink_ids
                    ):
                        _retain_links(entry, retained_entries, inspected_entries)
                        with suppress(RuntimeError):  # Older Python raises on symlink loops.
                            retained_target_ids.add(entry_identity(entry.resolve()))
        retained_ids = retained_target_ids | {entry_identity(path) for path in retained_entries}
    except OSError as exc:
        raise XLocaleError(f"Could not inspect locale aliases under {output_root}: {exc}") from exc

    prune_candidates = {
        path for path, identity in unlink_candidates.items() if identity not in retained_ids
    }
    manifest_to_delete = (
        manifest_delete_candidate
        if manifest_delete_candidate is not None and manifest_delete_candidate in prune_candidates
        else None
    )
    prune_by_entry = {}
    base_pruned = False
    for path, locale in owned:
        if path in prune_candidates:
            prune_by_entry.setdefault(unlink_candidates[path], path)
            base_pruned |= locale == config.base_language
    return list(prune_by_entry.values()), base_pruned, manifest_to_delete


def prepare_pull_export(
    config: Config,
    export: ValidatedExport,
    *,
    output_root: Path,
    write_manifest: bool,
) -> PullPlan:
    """Resolve all writes and deletions before creating directories or changing files."""
    data = export.data
    if output_root.exists() and not output_root.is_dir():
        raise XLocaleError(f"Expected an output directory, got file '{output_root}'")
    scope = pull_scope_locales(config, data)
    validate_locale_selection(scope)
    writes: list[tuple[Path, dict[str, str]]] = []
    retained_entries: set[Path] = set()
    inspected_entries: set[Path] = set()
    manifest_path = None
    manifest = None
    base_touched = False

    def retain_write_path(*parts: str) -> Path:
        target = resolve_under_output(output_root, *parts)
        _retain_links(output_root.joinpath(*parts), retained_entries, inspected_entries)
        return target

    def plan_write(strings: dict[str, str], *parts: str) -> None:
        writes.append((retain_write_path(*parts), strings))

    if config.layout is Layout.modular:
        for slug, maps in data["modules"].items():
            for locale in scope:
                if locale in maps:
                    base_touched |= locale == config.base_language
                    plan_write(maps[locale], slug, f"{locale}.json")
        unassigned = {
            locale: data["unassigned"][locale] for locale in scope if locale in data["unassigned"]
        }
        if any(unassigned.values()):
            for locale, strings in unassigned.items():
                base_touched |= locale == config.base_language
                plan_write(strings, UNASSIGNED_SLUG, f"{locale}.json")
        if write_manifest:
            manifest = data["manifest"]
            manifest_path = retain_write_path("manifest.json")
        else:
            manifest_path = resolve_under_output(output_root, "manifest.json", follow_leaf=False)
    else:
        for locale in scope:
            if locale in data:
                base_touched |= locale == config.base_language
                plan_write(data[locale], f"{locale}.json")
    expected = {path for path, _ in writes}
    if len(expected) != len(writes) or (manifest is not None and manifest_path in expected):
        raise XLocaleError("Locale files and manifest must resolve to distinct paths")
    if manifest is not None:
        expected.add(manifest_path)
    prune, base_pruned, manifest_to_delete = _select_prune_paths(
        config,
        output_root,
        scope,
        expected=expected,
        unselected=export.project_locales.difference(scope),
        retained_entries=retained_entries,
        inspected_entries=inspected_entries,
        manifest_delete_candidate=manifest_path if manifest is None else None,
    )
    base_touched |= base_pruned
    if manifest is None:
        manifest_path = manifest_to_delete
    # Resolve every directory that cleanup may inspect, including _unassigned symlinks.
    if config.layout is Layout.modular:
        resolve_under_output(output_root, UNASSIGNED_SLUG)
    for path in [
        *(path for path, _ in writes),
        *prune,
        *([manifest_path] if manifest_path else []),
    ]:
        if not path.is_symlink() and path.exists() and not path.is_file():
            raise XLocaleError(f"Expected a locale file, got directory '{path}'")
        for parent in path.parents:
            if parent.exists() and not parent.is_dir():
                raise XLocaleError(f"Expected a directory, got file '{parent}'")
            if parent == output_root:
                break
    return PullPlan(
        config=config,
        output_root=output_root,
        writes=writes,
        expected_paths=expected,
        prune_paths=prune,
        manifest_path=manifest_path,
        manifest=manifest,
        base_locale_touched=base_touched,
    )


def apply_pull_export(plan: PullPlan) -> PullApplyResult:
    """Apply only a validated and fully prepared pull plan."""
    plan.output_root.mkdir(parents=True, exist_ok=True)
    reports = [write_locale_file_reported(path, strings) for path, strings in plan.writes]
    manifest_written = None
    manifest_deleted = False
    if plan.manifest_path is not None:
        if plan.manifest is not None:
            _atomic_write_text(
                plan.manifest_path,
                json.dumps(plan.manifest, ensure_ascii=False, indent=2) + "\n",
            )
            manifest_written = plan.manifest_path
        elif plan.manifest_path.is_symlink() or plan.manifest_path.exists():
            plan.manifest_path.unlink()
            manifest_deleted = True
    deleted: list[Path] = []
    pruned_reports: list[PulledFileReport] = []
    for path in plan.prune_paths:
        old_strings = {} if path.is_symlink() else _read_old_string_map(path)
        pruned_reports.append(
            PulledFileReport(
                path=path, keys=sorted(old_strings), removed_keys=sorted(old_strings), written=False
            )
        )
        path.unlink()
        deleted.append(path)
    if plan.config.layout is Layout.modular:
        _prune_empty_module_dirs(plan.output_root)
    return PullApplyResult(
        reports=reports,
        pruned_reports=pruned_reports,
        expected_paths=plan.expected_paths,
        deleted_paths=deleted,
        manifest_written=manifest_written,
        manifest_deleted=manifest_deleted,
        base_locale_touched=plan.base_locale_touched,
    )


def file_module_locale(path: Path, output_dir: Path) -> tuple[str | None, str]:
    """Return ``(module_or_none, locale)`` from a pulled locale file path."""
    root = output_dir.resolve()
    target = path.resolve()
    rel = target.relative_to(root) if target.is_relative_to(root) else Path(target.name)
    locale = Path(rel.name).stem
    module = rel.parts[0] if len(rel.parts) > 1 else None
    return module, locale
