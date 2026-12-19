"""Real CLI processes must preserve content and fail before destructive sync phases."""

from __future__ import annotations

import json
import os
import select
import subprocess

import pytest

from .support import (
    REPO_ROOT,
    combined_output,
    create_module,
    create_string,
    create_test_project,
    publish_strings,
    run_locale,
    unpublish_strings,
    write_config,
    write_json,
)


def _workspace(workspace, api_base_url, project):
    write_config(
        workspace,
        api_url=api_base_url,
        api_key=project.api_key,
        project_id=project.id,
        layout=project.layout,
        base_language="vi",
        locales=["vi", "en"],
    )
    return workspace / "locales" / ("auth/vi.json" if project.layout == "modular" else "vi.json")


def test_module_whitespace_cannot_overwrite_an_existing_draft(
    workspace, api_base_url, admin_client, modular_project
):
    project = modular_project
    module = create_module(admin_client, project.id, "auth")
    row = create_string(
        admin_client, project.id, key="title", source_text="Remote edit", module_id=module["id"]
    )
    _workspace(workspace, api_base_url, project)
    write_json(workspace / "locales/auth /vi.json", {"title": "Stale local"})
    result = run_locale(workspace, "push", "--json")
    detail = admin_client.get(f"/api/projects/{project.id}/strings/{row['id']}").json()
    assert detail["source_text"] == "Remote edit"
    assert result.returncode == 3, combined_output(result)


def test_public_pull_prunes_linked_module_after_last_string_is_unpublished(
    workspace, api_base_url, admin_client, modular_project
):
    project = modular_project
    module = create_module(admin_client, project.id, "auth")
    row = create_string(
        admin_client,
        project.id,
        key="title",
        source_text="Title",
        module_id=module["id"],
        translations={"en": "Live"},
    )
    publish_strings(admin_client, project.id, [row["id"]])
    _workspace(workspace, api_base_url, project)
    root = workspace / "locales"
    (root / "_store/auth").mkdir(parents=True)
    (root / "auth").symlink_to("_store/auth", target_is_directory=True)
    args = ("pull", "--stage", "public", "--locales", "en")
    first = run_locale(workspace, *args)
    assert first.returncode == 0, combined_output(first)
    assert json.loads((root / "auth/en.json").read_text()) == {"title": "Live"}
    unpublish_strings(admin_client, project.id, [row["id"]])
    second = run_locale(workspace, *args)
    assert second.returncode == 0, combined_output(second)
    assert not (root / "_store/auth/en.json").exists()
    assert (root / "auth").is_dir()


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_sync_preserves_json_punctuation_and_empty_sources(
    workspace, api_base_url, admin_client, layout
):
    project = create_test_project(admin_client, layout=layout)
    source = _workspace(workspace, api_base_url, project)
    strings = {
        "punctuation, }": 'Đăng nhập, } and, ] with "quote" and \\',
        "blank": "",
        "icu": "{n, plural, one {One} other {Many, }}",
    }
    write_json(source, strings)
    result = run_locale(workspace, "sync")
    assert result.returncode == 0, combined_output(result)
    assert json.loads(source.read_text()) == strings
    repeat = run_locale(workspace, "push")
    assert repeat.returncode == 0, combined_output(repeat)
    assert "Nothing to push" in repeat.stdout
    assert json.loads((workspace / ".x-locale/push-index.json").read_text())["version"] == 2
    listed = admin_client.get(f"/api/projects/{project.id}/strings").json()["items"]
    publish_strings(admin_client, project.id, [row["id"] for row in listed])
    blocked = run_locale(workspace, "pull", "--stage", "public")
    assert blocked.returncode == 1 and "--force" in blocked.stderr
    public = run_locale(workspace, "pull", "--stage", "public", "--force")
    assert public.returncode == 0, combined_output(public)
    assert json.loads(source.read_text()) == strings


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_cli_accepts_base_language_also_in_project_targets(
    workspace, api_base_url, admin_client, layout
):
    project = create_test_project(admin_client, layout=layout, target_languages=["en", "vi"])
    source = _workspace(workspace, api_base_url, project)
    strings = {"hello": "Xin chào"}
    write_json(source, strings)
    for command in ("push", "pull", "sync", "status"):
        result = run_locale(workspace, command)
        assert result.returncode == 0, combined_output(result)
        assert json.loads(source.read_text()) == strings


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("deletion", ["pending", "tombstone"])
def test_sync_protects_deleted_keys_and_push_allows_unrelated_creates(
    workspace, api_base_url, admin_client, layout, deletion
):
    project = create_test_project(admin_client, layout=layout)
    source = _workspace(workspace, api_base_url, project)
    write_json(source, {"gone": "Old"})
    first = run_locale(workspace, "push")
    assert first.returncode == 0, combined_output(first)
    row = admin_client.get(f"/api/projects/{project.id}/strings").json()["items"][0]
    if deletion == "pending":
        publish_strings(admin_client, project.id, [row["id"]])
    admin_client.delete(f"/api/projects/{project.id}/strings/{row['id']}").raise_for_status()
    index = workspace / ".x-locale/push-index.json"
    before = index.read_bytes()
    source_before = source.read_bytes()
    result = run_locale(workspace, "sync")
    assert result.returncode == 1, combined_output(result)
    assert "Restore them" in combined_output(result)
    assert source.read_bytes() == source_before
    assert index.read_bytes() == before
    assert not (workspace / ".x-locale/push-index.pending").exists()
    detail = admin_client.get(f"/api/projects/{project.id}/strings/{row['id']}").json()
    if deletion == "pending":
        assert detail["pending_delete"]
    else:
        assert detail["deleted_at"] is not None
    write_json(source, {"gone": "Local edit", "fresh": "Safe create"})
    full = run_locale(workspace, "push", "--full")
    assert full.returncode == 1, combined_output(full)
    draft = admin_client.get(f"/api/projects/{project.id}/export", params={"layout": "flat"}).json()
    assert draft["vi"] == {"fresh": "Safe create"}


def test_stale_base_config_does_not_overwrite_server_source(
    workspace, api_base_url, admin_client, flat_project
):
    row = create_string(admin_client, flat_project.id, key="hello", source_text="Xin chào")
    write_config(
        workspace,
        api_url=api_base_url,
        api_key=flat_project.api_key,
        project_id=flat_project.id,
        base_language="en",
        locales=["en"],
    )
    source = workspace / "locales/en.json"
    write_json(source, {"hello": "English local"})
    result = run_locale(workspace, "sync")
    assert result.returncode == 1, combined_output(result)
    assert "does not match" in combined_output(result)
    detail = admin_client.get(f"/api/projects/{flat_project.id}/strings/{row['id']}").json()
    assert detail["source_text"] == "Xin chào"
    assert json.loads(source.read_text()) == {"hello": "English local"}
    assert not (workspace / ".x-locale/push-index.json").exists()


def test_invalid_modular_source_is_not_overwritten_by_sync(
    workspace, api_base_url, admin_client, modular_project
):
    valid = _workspace(workspace, api_base_url, modular_project)
    write_json(valid, {"valid": "Valid"})
    bad = workspace / "locales/bad/vi.json"
    bad.parent.mkdir()
    text = '[{"local_only":"Unuploaded work"}]'
    bad.write_text(text)
    result = run_locale(workspace, "sync")
    assert result.returncode == 1, combined_output(result)
    assert "bad/vi.json" in combined_output(result)
    assert bad.read_text() == text
    assert admin_client.get(f"/api/projects/{modular_project.id}/strings").json()["items"] == []
    assert admin_client.get(f"/api/projects/{modular_project.id}/modules").json() == []


@pytest.mark.parametrize("deletion", ["pending", "tombstone"])
def test_push_respects_module_scoped_deleted_keys(
    workspace, api_base_url, admin_client, deletion
):
    project = create_test_project(admin_client, layout="modular")
    root = f"/api/projects/{project.id}"
    admin_client.patch(root, json={"allow_duplicate_keys": True}).raise_for_status()
    auth_module = create_module(admin_client, project.id, "auth")
    home_module = create_module(admin_client, project.id, "home")
    auth = create_string(
        admin_client, project.id, key="title", source_text="Auth", module_id=auth_module["id"]
    )
    home = create_string(
        admin_client, project.id, key="title", source_text="Home", module_id=home_module["id"]
    )
    source = _workspace(workspace, api_base_url, project)
    write_json(source, {"title": "Auth"})
    first = run_locale(workspace, "push")
    assert first.returncode == 0, combined_output(first)
    if deletion == "pending":
        publish_strings(admin_client, project.id, [home["id"]])
    admin_client.delete(f"{root}/strings/{home['id']}").raise_for_status()
    write_json(source, {"title": "Updated auth"})
    result = run_locale(workspace, "push", confirm_upload=True)
    assert result.returncode == 0, combined_output(result)
    saved = admin_client.get(f"{root}/strings/{auth['id']}")
    saved.raise_for_status()
    assert saved.json()["source_text"] == "Updated auth"
    removed = admin_client.get(f"{root}/strings/{home['id']}")
    removed.raise_for_status()
    if deletion == "pending":
        assert removed.json()["pending_delete"]
    else:
        assert removed.json()["deleted_at"] is not None

    # The actual deleted identity stays blocked.
    write_json(workspace / "locales/home/vi.json", {"title": "Must not restore"})
    index = workspace / ".x-locale/push-index.json"
    before = index.read_bytes()
    rejected = run_locale(workspace, "push")
    assert rejected.returncode == 1, combined_output(rejected)
    assert "home/title" in combined_output(rejected)
    assert index.read_bytes() == before
    assert not (workspace / ".x-locale/push-index.pending").exists()


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_public_sync_preserves_draft_and_detects_concurrent_edits(
    workspace, api_base_url, admin_client, layout
):
    project = create_test_project(admin_client, layout=layout)
    source = _workspace(workspace, api_base_url, project)
    write_json(source, {"title": "Live"})
    assert run_locale(workspace, "sync").returncode == 0
    endpoint = f"/api/projects/{project.id}/strings"
    row = admin_client.get(endpoint).json()["items"][0]
    publish_strings(admin_client, project.id, [row["id"]])
    write_json(source, {"title": "New draft"})
    preview = run_locale(workspace, "sync", "--stage", "public", "--dry-run", "--json")
    assert preview.returncode == 0, combined_output(preview)
    assert not json.loads(preview.stdout)["pull"]["summary"]["base_touched"]
    assert admin_client.get(endpoint).json()["items"][0]["source_text"] == "Live"
    sync = run_locale(workspace, "sync", "--stage", "public", confirm_upload=True)
    assert sync.returncode == 0, combined_output(sync)
    assert json.loads(source.read_text())["title"] == "New draft"
    assert "Nothing to push" in run_locale(workspace, "push").stdout
    assert admin_client.get(endpoint).json()["items"][0]["source_text"] == "New draft"
    admin_client.patch(
        f"{endpoint}/{row['id']}", json={"source_text": "Elsewhere"}
    ).raise_for_status()
    status = run_locale(workspace, "status", "--json")
    assert status.returncode == 1 and json.loads(status.stdout)["summary"]["pull"] == 1
    write_json(source, {"title": "Edited here"})
    conflict = run_locale(workspace, "sync", "--json")
    assert conflict.returncode == 5, combined_output(conflict)
    assert admin_client.get(endpoint).json()["items"][0]["source_text"] == "Elsewhere"
    assert json.loads(source.read_text())["title"] == "Edited here"


@pytest.mark.parametrize(
    "changed",
    [
        "selected",
        "skipped",
        "replace",
        "roundtrip",
        "target",
        "local_push",
        "local_sync",
    ],
)
def test_changes_during_final_confirmation(
    workspace, api_base_url, admin_client, flat_project, changed
):
    source = _workspace(workspace, api_base_url, flat_project)
    write_json(source, {"a": "A", "b": "B"})
    assert run_locale(workspace, "push").returncode == 0
    index = workspace / ".x-locale/push-index.json"
    before = index.read_bytes()
    local_race = changed.startswith("local_")
    write_json(
        source,
        {"a": "Local A", "b": "B" if local_race else "Local B", "fresh": "Fresh"},
    )
    root = f"/api/projects/{flat_project.id}"
    rows = admin_client.get(f"{root}/strings").json()["items"]
    key = "b" if changed == "skipped" else "a"
    row = next(item for item in rows if item["key"] == key)
    endpoint = f"{root}/strings/{row['id']}"
    cli = REPO_ROOT / "cli-js"
    command = [
        "node",
        "--require",
        str(cli / "e2e/terminal.cjs"),
        str(cli / "dist/loc.js"),
        "sync" if changed == "local_sync" else "push",
        "--force",
        "--detailed-exit-codes",
    ]
    with subprocess.Popen(
        command,
        cwd=workspace,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as proc:
        try:
            proc.stdin.write(b"1\n")
            proc.stdin.flush()
            prompts = b""
            while b"[y/N]" not in prompts:
                assert select.select([proc.stdout], [], [], 10)[0], prompts
                chunk = os.read(proc.stdout.fileno(), 4096)
                assert chunk, prompts
                prompts += chunk
            if local_race:
                write_json(source, {"a": "New local edit", "b": "B"})
            elif changed == "replace":
                admin_client.delete(endpoint).raise_for_status()
                replacement = create_string(
                    admin_client,
                    flat_project.id,
                    key="a",
                    source_text="A",
                    translations={"en": "New meaning"},
                )
                assert replacement["id"] != row["id"]
            elif changed == "target":
                admin_client.patch(
                    endpoint, json={"translations": {"en": "New target"}}
                ).raise_for_status()
            else:
                admin_client.patch(
                    endpoint, json={"source_text": "Concurrent"}
                ).raise_for_status()
                if changed == "roundtrip":
                    admin_client.patch(
                        endpoint, json={"source_text": "A"}
                    ).raise_for_status()
            _, errors = proc.communicate(b"y\n", timeout=10)
        finally:
            if proc.poll() is None:
                proc.kill()
    export = admin_client.get(f"{root}/export", params={"layout": "flat"}).json()
    draft = export["vi"]
    if local_race:
        assert proc.returncode == 5 and b"changed during review" in errors
        assert draft == {"a": "A", "b": "B"}
        assert json.loads(source.read_text()) == {"a": "New local edit", "b": "B"}
        assert not (source.parent / "en.json").exists()
        assert index.read_bytes() == before
    elif changed in {"selected", "replace", "roundtrip"}:
        assert proc.returncode == 5 and b'Conflict: "a"' in errors and b"409" in errors
        assert draft == {"a": "Concurrent" if changed == "selected" else "A", "b": "B"}
        assert index.read_bytes() == before
        if changed == "replace":
            assert export["en"]["a"] == "New meaning"
    elif changed == "target":
        assert proc.returncode == 0, errors
        assert draft == {"a": "Local A", "b": "B", "fresh": "Fresh"}
        assert export["en"]["a"] == "New target"
    else:
        assert proc.returncode == 0, errors
        assert draft == {"a": "Local A", "b": "Concurrent", "fresh": "Fresh"}
        diff = run_locale(workspace, "diff", "--json")
        assert diff.returncode == 5
        assert json.loads(diff.stdout)["changes"][0]["previous"] == "B"
    assert not (workspace / ".x-locale/push-index.pending").exists()
