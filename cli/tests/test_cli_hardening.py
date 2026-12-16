"""Regression coverage for CLI release audit #14."""

import json
import os
import stat
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from importlib import import_module
from pathlib import Path
from threading import Barrier

import pytest
from tests.sync_support import sync_state
from tests.test_init import fake_bootstrap
from tests.test_sync_safety import Api, config_for
from tests.test_sync_safety import workspace as workspace_fixture
from typer.testing import CliRunner
from x_locale_cli import push_index
from x_locale_cli.app import app
from x_locale_cli.config import CONFIG_FILE, load_config, save_config
from x_locale_cli.errors import XLocaleError
from x_locale_cli.io import (
    apply_pull_export,
    load_json_file,
    prepare_pull_export,
    scan_modular_base,
)
from x_locale_cli.models import ChangeItem, Config
from x_locale_cli.ops import load_status_snapshot, pull_translations, push_strings
from x_locale_cli.push_index import (
    atomic_write_push_index,
    index_file_path,
    load_push_index,
    scope_from_config,
)
from x_locale_cli.report import _print_change_section
from x_locale_cli.validation import validate_export
from x_locale_cli.workspace import workspace_write_lock

workspace = workspace_fixture


@pytest.mark.parametrize(
    ("contents", "message"),
    [
        ("stage: prod", "stage"),
        ("stage: ''", "stage"),
        ("layout: modulr", "layout"),
        ("layout: null", "layout"),
        ("locales: true", "locales"),
        ("locales: [en, false]", "locales"),
        ('manifest: "false"', "manifest"),
        ("output_dir: [locales]", "output_dir"),
        ("api_url: 'http://[bad'", "api_url"),
        ("stage: [", "YAML"),
        ("- public", "mapping"),
        ("false", "mapping"),
    ],
)
def test_invalid_config_exits_cleanly(workspace, contents, message):
    CONFIG_FILE.write_text(contents, encoding="utf-8")
    result = CliRunner().invoke(app, ["pull"])
    assert isinstance(result.exception, SystemExit)
    assert result.exit_code == 1
    assert message in result.output


@pytest.mark.parametrize("command", ["init", "status"])
def test_invalid_environment_key_exits_without_printing_key(workspace, monkeypatch, command):
    key = "fixture-é"
    monkeypatch.setenv("X_LOCALE_API_KEY", key)
    CONFIG_FILE.write_text("project_slug: demo\n", encoding="utf-8")
    args = [command, "--yes"] if command == "init" else [command]
    result = CliRunner().invoke(app, args)
    assert isinstance(result.exception, SystemExit)
    assert result.exit_code == 1
    assert "X_LOCALE_API_KEY" in result.output
    assert key not in result.output


@pytest.mark.parametrize(
    ("address", "expected_url"),
    [
        ("example.test", "https://example.test"),
        ("localhost.:8000", "http://localhost.:8000"),
        ("[::1]:8000", "http://[::1]:8000"),
        ("http://example.test", "http://example.test"),
    ],
)
def test_init_uses_environment_key_without_saving_it(workspace, monkeypatch, address, expected_url):
    monkeypatch.setenv("X_LOCALE_API_KEY", " fixture-env-key ")
    with fake_bootstrap():
        result = CliRunner().invoke(app, ["init", "-u", address, "--yes"])
    assert result.exit_code == 0, result.output
    assert "fixture-env-key" not in CONFIG_FILE.read_text(encoding="utf-8")
    assert load_config().api_url == expected_url
    assert load_config().api_key == "fixture-env-key"


def test_explicit_init_key_precedes_environment(workspace, monkeypatch):
    monkeypatch.setenv("X_LOCALE_API_KEY", "env-key")
    with fake_bootstrap():
        result = CliRunner().invoke(app, ["init", "--api-key", "flag-key", "--yes"])
    assert result.exit_code == 0, result.output
    assert load_config().api_key == "flag-key"


@pytest.mark.skipif(os.name == "nt", reason="POSIX permission modes")
def test_config_is_private_before_atomic_replace(workspace, monkeypatch):
    CONFIG_FILE.write_text("previous", encoding="utf-8")
    CONFIG_FILE.chmod(0o644)
    replace_file = os.replace
    replacements = []

    def check_replace(source, destination):
        assert stat.S_IMODE(source.stat().st_mode) == 0o600
        assert destination.read_text(encoding="utf-8") == "previous"
        replacements.append(destination)
        replace_file(source, destination)

    monkeypatch.setattr(os, "replace", check_replace)
    previous_mask = os.umask(0)
    try:
        save_config(Config(api_url="https://example.test", api_key="fixture"))
    finally:
        os.umask(previous_mask)
    assert replacements == [CONFIG_FILE]
    assert stat.S_IMODE(CONFIG_FILE.stat().st_mode) == 0o600


def test_push_index_concurrent_writers_publish_complete_snapshot(workspace, monkeypatch):
    scope = scope_from_config(Config(api_url="https://example.test", api_key="fixture"))
    replace_file = os.replace
    ready = Barrier(2, timeout=5)
    documents = [{"one": "first"}, {"two": "second"}]

    def replace_after_both_writes(source, destination):
        ready.wait()
        replace_file(source, destination)

    monkeypatch.setattr(os, "replace", replace_after_both_writes)
    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(lambda entries: atomic_write_push_index(scope, entries), documents))
    assert json.loads(index_file_path().read_text(encoding="utf-8"))["entries"] in documents
    assert list(index_file_path().parent.iterdir()) == [index_file_path()]


def test_push_index_failed_replace_cleans_up(workspace, monkeypatch):
    scope = scope_from_config(Config(api_url="https://example.test", api_key="fixture"))
    atomic_write_push_index(scope, {"old": "digest"})

    def fail_replace(source, destination):
        raise OSError("fixture failure")

    monkeypatch.setattr(os, "replace", fail_replace)
    with pytest.raises(OSError, match="fixture failure"):
        atomic_write_push_index(scope, {})
    assert json.loads(index_file_path().read_text(encoding="utf-8"))["entries"] == {"old": "digest"}
    assert list(index_file_path().parent.iterdir()) == [index_file_path()]


def test_pull_prints_bracketed_keys_and_output_path(workspace, capsys):
    config = config_for(workspace)
    config = replace(config, output_dir="locales[red]")
    key = "label[/dim] [red]"
    api = Api(config, {"vi": {key: "fixture"}, "en": {}})
    with api.client:
        pull_translations(config, client=api.client)
    output = capsys.readouterr().out
    assert key in output
    assert "locales[red]" in output


def test_pull_error_prints_bracketed_path(workspace):
    CONFIG_FILE.write_text(
        "project_slug: fixture\noutput_dir: 'locales[/dim]'\n", encoding="utf-8"
    )
    result = CliRunner().invoke(app, ["push"])
    assert isinstance(result.exception, SystemExit)
    assert result.exit_code == 1
    assert "[/dim]" in result.output


def test_locale_json_accepts_bom(tmp_path):
    path = tmp_path / "locale.json"
    path.write_text('{"hello": "Xin chào",}', encoding="utf-8-sig")
    assert load_json_file(path) == {"hello": "Xin chào"}


def test_locale_json_read_errors_name_file(tmp_path):
    path = tmp_path / "missing.json"
    with pytest.raises(XLocaleError, match="missing.json"):
        load_json_file(path)


def _deny_stat(monkeypatch, target: Path, message: str, *, attr: str = "stat") -> None:
    real_os_op = getattr(os, attr)
    real_path_op = getattr(Path, attr)

    def checked_os_op(path, *args, **kwargs):
        if path in (target, str(target)):
            raise PermissionError(message)
        return real_os_op(path, *args, **kwargs)

    def checked_path_op(path, *args, **kwargs):
        if path == target:
            raise PermissionError(message)
        return real_path_op(path, *args, **kwargs)

    monkeypatch.setattr(os, attr, checked_os_op)
    monkeypatch.setattr(Path, attr, checked_path_op)


def test_unreadable_modular_source_stops_push_before_http(workspace, monkeypatch):
    config = config_for(workspace, "modular")
    blocked = config.output_path / "locked" / "vi.json"
    blocked.parent.mkdir()
    blocked.write_text('{"missing": "from push"}', encoding="utf-8")
    api = Api(config)
    _deny_stat(monkeypatch, blocked, "fixture: locale access denied")
    with pytest.raises(XLocaleError, match="locked[/\\\\]vi.json"):
        push_strings(config, client=api.client)
    assert api.calls == []


def test_unreadable_flat_source_stops_push_and_status(workspace, monkeypatch):
    config = config_for(workspace, "flat")
    blocked = config.output_path / "vi.json"
    api = Api(config)
    _deny_stat(monkeypatch, blocked, "fixture: locale access denied")
    with pytest.raises(XLocaleError, match=r"vi\.json"):
        push_strings(config, client=api.client)
    assert api.calls == []
    with pytest.raises(XLocaleError, match=r"vi\.json"):
        load_status_snapshot(config, export={"vi": {}, "en": {}}, state=sync_state(config))


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_symlink_loop_flat_source_stops_push_and_status(workspace):
    config = config_for(workspace, "flat")
    loop = config.output_path / "vi.json"
    loop.unlink()
    loop.symlink_to(loop.name)
    api = Api(config)
    with pytest.raises(XLocaleError, match=r"vi\.json"):
        push_strings(config, client=api.client)
    assert api.calls == []
    with pytest.raises(XLocaleError, match=r"vi\.json"):
        load_status_snapshot(config, export={"vi": {}, "en": {}}, state=sync_state(config))


def test_pull_replaces_corrupt_existing_locale(workspace):
    config = config_for(workspace)
    (config.output_path / "vi.json").write_bytes(b"\xff")
    api = Api(config, {"vi": {"hello": "Xin chào"}, "en": {"hello": "Hello"}})
    with api.client:
        pull_translations(config, client=api.client)
    assert load_json_file(config.output_path / "en.json") == {"hello": "Hello"}
    assert load_json_file(config.output_path / "vi.json") == {"hello": "Xin chào"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_pull_prune_plans_to_unlink_the_locale_symlink(workspace, layout):
    config = replace(config_for(workspace, layout), locales=["vi", "ko"])
    root = config.output_path
    target = root / "fixture.json"
    target.write_text('{"fixture": "keep"}', encoding="utf-8")
    folder = root if layout == "flat" else root / "auth"
    link = folder / "ko.json"
    link.symlink_to(target)
    export = {"vi": {"hello": "new"}}
    if layout == "modular":
        export = {
            "modules": {"auth": {"vi": {"hello": "new"}}},
            "unassigned": {"vi": {}},
            "manifest": {"modules": ["auth"], "locales": ["vi"], "base_language": "vi"},
        }
    validated = validate_export(config, export, sync_state(config, locales=["vi"]))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.prune_paths == [link]
    apply_pull_export(plan)
    assert not link.is_symlink()
    assert target.read_text(encoding="utf-8") == '{"fixture": "keep"}'


def test_malformed_yaml_reports_location_without_source_text(workspace):
    CONFIG_FILE.write_text("api_key: [fixture-key: :", encoding="utf-8")
    result = CliRunner().invoke(app, ["pull"])
    assert result.exit_code == 1
    assert "line 1" in result.output
    assert "fixture-key" not in result.output


def test_duplicate_yaml_key_cannot_override_public_stage(workspace, monkeypatch):
    CONFIG_FILE.write_text(
        "project_slug: demo\nstage: public\nstage: draft\nbase_language: vi\n", encoding="utf-8"
    )
    api = Api(config_for(workspace))
    monkeypatch.setattr("x_locale_cli.ops.api_client", lambda config: api.client)
    result = CliRunner().invoke(app, ["pull"])
    assert result.exit_code == 1
    assert "Duplicate YAML key" in result.output
    assert "line 3" in result.output
    assert api.calls == []


@pytest.mark.parametrize("merge", ["<<: *defaults", "? !!merge [<<]\n: *defaults"])
def test_yaml_merge_allows_explicit_config_override(workspace, merge):
    CONFIG_FILE.write_text(
        f"defaults: &defaults {{stage: draft}}\n{merge}\nstage: public\n", encoding="utf-8"
    )
    assert load_config().stage.value == "public"


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_pull_preserves_an_active_locale_symlink_chain(workspace):
    config = replace(config_for(workspace), locales=["vi", "ko"])
    current = config.output_path / "vi.json"
    intermediate = config.output_path / "ko.json"
    stored = config.output_path / "stored.json"
    current.rename(stored)
    current.symlink_to(intermediate.name)
    intermediate.symlink_to(stored.name)
    export = {"vi": {"hello": "updated"}}
    validated = validate_export(config, export, sync_state(config, locales=["vi"]))
    plan = prepare_pull_export(config, validated, output_root=config.output_path, write_manifest=False)
    assert plan.prune_paths == []
    apply_pull_export(plan)
    assert current.is_symlink()
    assert intermediate.is_symlink()
    assert load_json_file(current) == {"hello": "updated"}


@pytest.mark.parametrize("flag, label", [("--api-url", "API URL"), ("--web-url", "Web URL")])
def test_init_rejects_malformed_origins(workspace, flag, label):
    result = CliRunner().invoke(app, ["init", "--api-key", "fixture", flag, "[bad", "--yes"])
    assert isinstance(result.exception, SystemExit)
    assert result.exit_code == 1
    assert label in result.output
    assert not CONFIG_FILE.exists()


@pytest.mark.parametrize("encoding", ["utf-8-sig", "invalid UTF-8"])
def test_push_index_load_handles_bom_and_invalid_encoding(workspace, encoding):
    config = Config(api_url="https://example.test", api_key="fixture")
    entries = {"key": "digest"}
    atomic_write_push_index(scope_from_config(config), entries)
    path = index_file_path()
    if encoding == "utf-8-sig":
        path.write_text(path.read_text(encoding="utf-8"), encoding=encoding)
        assert load_push_index(config).entries == entries
    else:
        path.write_bytes(b"\xff")
        assert load_push_index(config) is None


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_pruning_keeps_directory_aliases_used_by_active_locales(workspace):
    config = replace(config_for(workspace), locales=["vi", "ko"])
    root = config.output_path
    current = root / "vi.json"
    stored = root / "stored"
    stored.mkdir()
    current.rename(stored / "source.json")
    alias = root / "ko.json"
    alias.symlink_to(stored.name, target_is_directory=True)
    current.symlink_to(alias.name + "/source.json")

    export = {"vi": {"hello": "updated"}}
    validated = validate_export(config, export, sync_state(config, locales=["vi"]))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.prune_paths == []
    apply_pull_export(plan)
    assert load_json_file(current) == {"hello": "updated"}


def test_change_summary_prints_emoji_like_key_literally(capsys):
    key = ":warning: [/dim]"
    _print_change_section("Changed", [ChangeItem(key=key)])
    assert key in capsys.readouterr().out


@pytest.mark.parametrize("address", ["https://example\t.test", "https://256.0.0.1"])
def test_init_rejects_api_urls_that_httpx_cannot_use(workspace, address):
    result = CliRunner().invoke(
        app, ["init", "--api-key", "fixture", "--api-url", address, "--yes"]
    )
    assert isinstance(result.exception, SystemExit)
    assert result.exit_code == 1
    assert "API URL" in result.output


@pytest.mark.parametrize("contents", ["unused: 2026-02-31", "unused: !!int invalid"])
def test_config_handles_yaml_constructor_errors(workspace, contents):
    CONFIG_FILE.write_text(contents, encoding="utf-8")
    result = CliRunner().invoke(app, ["pull"])
    assert isinstance(result.exception, SystemExit)
    assert result.exit_code == 1
    assert "Invalid YAML" in result.output
    assert "unused" not in result.output


def test_blank_configured_key_falls_back_to_environment(workspace, monkeypatch):
    CONFIG_FILE.write_text("api_key: '   '\n", encoding="utf-8")
    monkeypatch.setenv("X_LOCALE_API_KEY", "fixture-key")
    assert load_config().api_key == "fixture-key"


@pytest.mark.parametrize(
    "document",
    [
        '{"version": 1e999, "entries": {}}',
        '{"version": ' + "9" * 5000 + ', "entries": {}}',
        '{"version": 2, "unknown": ' + "[" * 2000 + "0" + "]" * 2000 + "}",
    ],
)
def test_push_index_ignores_unusable_json(workspace, document):
    config = Config(api_url="https://example.test", api_key="fixture")
    index_file_path().write_text(document, encoding="utf-8")
    assert load_push_index(config) is None


def test_pull_replaces_existing_json_that_exceeds_decoder_limits(workspace):
    config = config_for(workspace)
    (config.output_path / "vi.json").write_text(
        "[" * 2000 + "0" + "]" * 2000, encoding="utf-8"
    )
    api = Api(config, {"vi": {"hello": "Xin chào"}, "en": {"hello": "Hello"}})
    with api.client:
        pull_translations(config, client=api.client)
    assert load_json_file(config.output_path / "vi.json") == {"hello": "Xin chào"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_disabled_manifest_preserves_directory_alias_used_by_locale(workspace):
    config = config_for(workspace, "modular")
    root = config.output_path
    current = root / "auth/vi.json"
    stored = root / "stored"
    stored.mkdir()
    current.rename(stored / "source.json")
    alias = root / "manifest.json"
    alias.symlink_to(stored.name, target_is_directory=True)
    current.symlink_to("../manifest.json/source.json")
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    validated = validate_export(config, export, sync_state(config))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.manifest_path is None
    result = apply_pull_export(plan)
    assert not result.manifest_deleted
    assert load_json_file(current) == {"hello": "updated"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
@pytest.mark.parametrize("unselected_alias", [True, False])
def test_pruning_checks_if_an_unselected_locale_depends_on_the_link(workspace, unselected_alias):
    config = replace(config_for(workspace), locales=["vi", "ko"])
    root = config.output_path
    stale = root / "ko.json"
    (stale.parent / "stored.json").write_text('{"hello": "keep"}', encoding="utf-8")
    stale.symlink_to("stored.json")
    untouched = root / "en.json"
    if unselected_alias:
        untouched.symlink_to(stale.name)
    export = {"vi": {"hello": "updated"}, "en": {"hello": "Hello"}}
    validated = validate_export(config, export, sync_state(config))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.prune_paths == ([] if unselected_alias else [stale])
    apply_pull_export(plan)
    assert load_json_file(root / "vi.json") == {"hello": "updated"}
    if unselected_alias:
        assert load_json_file(untouched) == {"hello": "keep"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_pruning_preserves_unselected_alias_in_symlinked_module(workspace):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    module = root / "auth"
    storage = root / ".stored"
    module.rename(storage)
    module.symlink_to(storage.name, target_is_directory=True)
    other = root / "other"
    other.mkdir()
    stale = other / "ko.json"
    (storage / "source.json").write_text('{"hello": "keep"}', encoding="utf-8")
    stale.symlink_to("../.stored/source.json")
    unselected = storage / "en.json"
    unselected.symlink_to("../other/ko.json")
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }

    validated = validate_export(config, export, sync_state(config))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.prune_paths == []
    apply_pull_export(plan)
    assert load_json_file(module / "en.json") == {"hello": "keep"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_pruning_preserves_unselected_alias_in_retired_symlinked_module(workspace):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    storage = root / ".stored"
    storage.mkdir()
    retired = root / "retired"
    retired.symlink_to(storage.name, target_is_directory=True)
    stale = root / "auth/ko.json"
    (stale.parent / "stored.json").write_text('{"hello": "keep"}', encoding="utf-8")
    stale.symlink_to("stored.json")
    (storage / "en.json").symlink_to("../auth/ko.json")
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }

    validated = validate_export(config, export, sync_state(config))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.prune_paths == []
    apply_pull_export(plan)
    assert load_json_file(retired / "en.json") == {"hello": "keep"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_prune_alias_inspection_failure_exits_before_writing(workspace, monkeypatch):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    protected = root / "protected"
    protected.mkdir()
    target = root / "auth/vi.json"
    stale = root / "auth/ko.json"
    stale.symlink_to(target.name)
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    real_iterdir = Path.iterdir

    def iterdir(path):
        if path == protected:
            raise PermissionError("fixture: directory listing denied")
        return real_iterdir(path)

    monkeypatch.setattr(Path, "iterdir", iterdir)
    validated = validate_export(config, export, sync_state(config))
    with pytest.raises(XLocaleError, match="inspect locale aliases"):
        prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert load_json_file(target) == {"k": "Local"}
    assert stale.is_symlink()


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_prune_alias_stat_permission_error_aborts_before_writing(workspace, monkeypatch):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    target = root / "auth/vi.json"
    stale = root / "auth/ko.json"
    stale.symlink_to(target.name)
    stored = workspace / "restricted" / "stored"
    stored.mkdir(parents=True)
    (root / "parked").symlink_to(stored, target_is_directory=True)
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    _deny_stat(monkeypatch, stored, "fixture: linked module directory is unreadable")
    validated = validate_export(config, export, sync_state(config))
    with pytest.raises(XLocaleError, match="inspect locale aliases"):
        prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert load_json_file(target) == {"k": "Local"}
    assert stale.is_symlink()


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_prune_non_symlink_module_stat_permission_error_aborts_before_writing(workspace, monkeypatch):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    target = root / "auth/vi.json"
    stale = root / "auth/ko.json"
    stale.symlink_to(target.name)
    locked = root / "locked"
    locked.mkdir()
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    _deny_stat(monkeypatch, locked, "fixture: module directory is unreadable")
    validated = validate_export(config, export, sync_state(config))
    with pytest.raises(XLocaleError, match="inspect locale aliases"):
        prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert load_json_file(target) == {"k": "Local"}
    assert stale.is_symlink()


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_prune_alias_lstat_permission_error_aborts_before_writing(workspace, monkeypatch):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    target = root / "auth/vi.json"
    stale = root / "auth/ko.json"
    stale.symlink_to(target.name)
    stored = workspace / "restricted" / "stored"
    stored.mkdir(parents=True)
    alias = stored / "en.json"
    alias.symlink_to(stale)
    (root / "parked").symlink_to(stored, target_is_directory=True)
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    _deny_stat(monkeypatch, alias, "fixture: linked alias entry is unreadable", attr="lstat")
    validated = validate_export(config, export, sync_state(config))
    with pytest.raises(XLocaleError, match="inspect locale aliases"):
        prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert load_json_file(target) == {"k": "Local"}
    assert stale.is_symlink()


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_pruning_ignores_unselected_alias_through_directory_symlink_loop(workspace):
    config = replace(config_for(workspace, "modular"), locales=["vi", "ko"])
    root = config.output_path
    stale = root / "auth/ko.json"
    stale.write_text('{"k": "Stale"}', encoding="utf-8")
    (root / "auth/loop").symlink_to("loop")
    (root / "auth/en.json").symlink_to("loop/target.json")
    export = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    validated = validate_export(config, export, sync_state(config))
    plan = prepare_pull_export(config, validated, output_root=root, write_manifest=False)
    assert plan.prune_paths == [stale]


@pytest.mark.parametrize("other_command", ["push", "pull", "sync"])
def test_push_keeps_workspace_lock_until_index_is_saved(workspace, monkeypatch, other_command):
    config = config_for(workspace)
    save_config(config)
    primary = Api(config)
    competing = Api(config)
    monkeypatch.setattr("x_locale_cli.ops.api_client", lambda config: competing.client)
    sync_command = import_module("x_locale_cli.commands.sync")
    monkeypatch.setattr(sync_command, "api_client", lambda config: competing.client)
    write_index = push_index.atomic_write_push_index

    def attempt_concurrent_run(scope, entries):
        with monkeypatch.context() as isolated:
            isolated.setattr(push_index, "atomic_write_push_index", write_index)
            result = CliRunner().invoke(app, [other_command])
        assert result.exit_code == 1
        assert "Another loc command" in result.output
        if other_command == "sync":
            assert "Sync" not in result.output
        assert competing.calls == []
        write_index(scope, entries)

    with monkeypatch.context() as isolated:
        isolated.setattr(push_index, "atomic_write_push_index", attempt_concurrent_run)
        push_strings(config, client=primary.client)

    result = CliRunner().invoke(app, [other_command])
    assert result.exit_code == 0, result.output


def test_push_dry_run_succeeds_while_workspace_lock_is_held(workspace, monkeypatch):
    config = config_for(workspace)
    save_config(config)
    api = Api(config)
    api.import_body["dry_run"] = True
    monkeypatch.setattr("x_locale_cli.ops.api_client", lambda cfg: api.client)
    with workspace_write_lock():
        result = CliRunner().invoke(app, ["push", "--dry-run"])
    assert result.exit_code == 0, result.output
    assert "Another loc command" not in result.output
    assert any(request.method == "POST" for request in api.calls)


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
@pytest.mark.parametrize(
    ("layout", "external_module", "alias_name"),
    [
        ("flat", False, "en.json"),
        ("flat", False, "en.JSON"),
        ("modular", False, "en.json"),
        ("modular", True, "en.json"),
    ],
)
def test_pruning_retains_regular_file_used_by_unselected_locale(
    workspace, layout, external_module, alias_name
):
    config = replace(config_for(workspace, layout), locales=["vi", "ko"])
    root = config.output_path
    folder = root if layout == "flat" else root / "auth"
    target = folder / "ko.json"
    target.write_text('{"hello": "keep"}', encoding="utf-8")
    alias_folder = folder
    if external_module:
        alias_folder = workspace / "stored"
        alias_folder.mkdir()
        (root / "parked").symlink_to(alias_folder, target_is_directory=True)
    alias = alias_folder / alias_name
    alias.symlink_to(target)
    data = {"vi": {"hello": "updated"}, "en": {}}
    if layout == "modular":
        data = {
            "modules": {"auth": data},
            "unassigned": {"vi": {}, "en": {}},
            "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
        }
    api = Api(config, data)
    pull_translations(config, client=api.client)
    assert target.is_file()
    assert load_json_file(alias) == {"hello": "keep"}


@pytest.mark.skipif(os.name == "nt", reason="simulate case-insensitive POSIX lookup")
@pytest.mark.parametrize("entry_kind", ["shared_file", "shared_link", "stale_link"])
def test_pruning_matches_case_variant_by_directory_entry(workspace, monkeypatch, entry_kind):
    config = replace(config_for(workspace), locales=["vi", "ko"])
    root = config.output_path
    candidate = root / "ko.json"
    actual = root / "KO.JSON"
    target = root / "shared.txt"
    if entry_kind == "shared_file":
        actual.write_text('{"hello": "keep"}', encoding="utf-8")
    else:
        target.write_text('{"hello": "keep"}', encoding="utf-8")
        actual.symlink_to(target.name)
    if entry_kind != "stale_link":
        (root / "en.json").symlink_to(actual.name)

    def match_alternate_case(operation):
        def lookup(path, *args, **kwargs):
            if path in (candidate, str(candidate), os.fsencode(candidate)):
                path = actual
            return operation(path, *args, **kwargs)

        return lookup

    # Keep POSIX Path equality and directory spellings while emulating filesystem lookup.
    monkeypatch.setattr(os, "stat", match_alternate_case(os.stat))
    monkeypatch.setattr(os, "lstat", match_alternate_case(os.lstat))
    monkeypatch.setattr(Path, "stat", match_alternate_case(Path.stat))
    monkeypatch.setattr(Path, "lstat", match_alternate_case(Path.lstat))
    data = {"vi": {"hello": "updated"}, "en": {}}
    export = validate_export(config, data, sync_state(config))
    plan = prepare_pull_export(config, export, output_root=root, write_manifest=False)
    assert plan.prune_paths == ([candidate] if entry_kind == "stale_link" else [])


@pytest.mark.skipif(os.name == "nt", reason="requires symlinks and case-sensitive names")
def test_case_sensitive_prune_keeps_distinct_hard_link_used_by_unselected_locale(workspace):
    config = replace(config_for(workspace), locales=["vi", "ko"])
    root = config.output_path
    target = root / "KO.JSON"
    candidate = root / "ko.json"
    target.write_text('{"hello": "keep"}', encoding="utf-8")
    if candidate.exists():
        pytest.skip("output filesystem is case-insensitive")
    os.link(target, candidate)
    alias = root / "en.json"
    alias.symlink_to(target.name)
    api = Api(config, {"vi": {"hello": "updated"}, "en": {}})
    pull_translations(config, client=api.client)
    assert not candidate.exists()
    assert load_json_file(alias) == {"hello": "keep"}


def test_modular_push_scan_ignores_case_variant_of_manifest(workspace, monkeypatch):
    config = config_for(workspace, "modular")
    path = config.output_path / "MANIFEST.JSON"
    path.touch()
    _deny_stat(monkeypatch, path, "fixture: manifest target is inaccessible")
    assert scan_modular_base(config.output_path, config.base_language) == {"auth": {"k": "Local"}}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
@pytest.mark.parametrize(
    ("target_kind", "command"),
    [("external", "pull"), ("loop", "pull"), ("locale", "pull"), ("external", "sync")],
)
def test_disabled_manifest_unlinks_alias_without_resolving_it(
    workspace, target_kind, command, monkeypatch
):
    config = config_for(workspace, "modular")
    path = config.output_path / "manifest.json"
    external = workspace / "stored-manifest.json"
    external.write_text("{}", encoding="utf-8")
    paths = {"external": external, "loop": path, "locale": config.output_path / "auth/vi.json"}
    path.symlink_to(paths[target_kind])
    _deny_stat(monkeypatch, path, "fixture: manifest target is inaccessible")
    data = {
        "modules": {"auth": {"vi": {"hello": "updated"}, "en": {}}},
        "unassigned": {"vi": {}, "en": {}},
        "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
    }
    api = Api(config, data)
    save_config(config)
    monkeypatch.setattr("x_locale_cli.ops.api_client", lambda config: api.client)
    monkeypatch.setattr(import_module("x_locale_cli.commands.sync"), "api_client", lambda config: api.client)
    result = CliRunner().invoke(app, [command])
    assert result.exit_code == 0, repr(result.exception)
    assert not path.is_symlink()
    assert external.read_text(encoding="utf-8") == "{}"
    assert load_json_file(paths["locale"]) == {"hello": "updated"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
@pytest.mark.parametrize(
    ("layout", "loop_name", "write_manifest"),
    [
        ("flat", "vi.json", False),
        ("modular", "auth", False),
        ("modular", "manifest.json", True),
        ("modular", "_unassigned", False),
    ],
)
def test_pull_rejects_symlink_loop_before_any_write(workspace, layout, loop_name, write_manifest):
    config = replace(config_for(workspace, layout), manifest=write_manifest)
    root = config.output_path
    loop = root / loop_name
    if loop_name == "vi.json":
        loop.unlink()
    elif loop_name == "auth":
        (loop / "vi.json").unlink()
        loop.rmdir()
    loop.symlink_to(loop_name)

    if layout == "flat":
        export = {"en": {"a": "Hello"}, "vi": {"a": "Xin chào"}}
    elif loop_name == "auth":
        export = {
            "modules": {
                "common": {"vi": {"a": "Xin chào"}, "en": {"a": "Hello"}},
                "auth": {"vi": {"a": "Xin chào"}, "en": {"a": "Hello"}},
            },
            "unassigned": {"vi": {}, "en": {}},
            "manifest": {
                "modules": ["common", "auth"],
                "locales": ["vi", "en"],
                "base_language": "vi",
            },
        }
    else:
        export = {
            "modules": {"auth": {"vi": {"a": "Xin chào"}, "en": {"a": "Hello"}}},
            "unassigned": {"vi": {}, "en": {}},
            "manifest": {"modules": ["auth"], "locales": ["vi", "en"], "base_language": "vi"},
        }

    api = Api(config, export)
    with pytest.raises(XLocaleError, match="inspect locale source"):
        pull_translations(config, client=api.client)

    if layout == "flat":
        assert not (root / "en.json").exists()
    elif loop_name == "auth":
        assert not (root / "common").exists()
    else:
        assert load_json_file(root / "auth/vi.json") == {"k": "Local"}


@pytest.mark.skipif(os.name == "nt", reason="symlink creation requires privileges on Windows")
def test_push_replaces_looping_push_index_symlink(workspace, capsys):
    config = config_for(workspace)
    index_path = index_file_path()
    index_path.symlink_to(index_path.name)
    api = Api(config)

    push_strings(config, client=api.client)

    output = capsys.readouterr().out
    assert "Warning:" not in output
    assert not index_path.is_symlink()
    assert index_path.is_file()
    loaded = load_push_index(config)
    assert loaded is not None
    assert list(loaded.entries) == ["k"]
