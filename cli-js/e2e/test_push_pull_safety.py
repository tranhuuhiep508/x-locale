"""Real CLI processes must preserve content and protect local and remote edits."""

from __future__ import annotations

import json
import os
import pty
import select
import subprocess
import termios
import time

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
    args = ("pull", "--publish")
    first = run_locale(workspace, *args)
    assert first.returncode == 0, combined_output(first)
    assert json.loads((root / "auth/en.json").read_text()) == {"title": "Live"}
    unpublish_strings(admin_client, project.id, [row["id"]])
    second = run_locale(workspace, *args, "--force")
    assert second.returncode == 0, combined_output(second)
    assert not (root / "_store/auth/en.json").exists()
    assert (root / "auth").is_dir()


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_push_and_pull_preserve_json_punctuation_and_empty_sources(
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
    result = run_locale(workspace, "push")
    assert result.returncode == 0, combined_output(result)
    assert run_locale(workspace, "pull").returncode == 0
    assert json.loads(source.read_text()) == strings
    repeat = run_locale(workspace, "push")
    assert repeat.returncode == 0, combined_output(repeat)
    assert "Nothing to push" in repeat.stdout
    assert json.loads((workspace / ".x-locale/push-index.json").read_text())["version"] == 2
    listed = admin_client.get(f"/api/projects/{project.id}/strings").json()["items"]
    publish_strings(admin_client, project.id, [row["id"] for row in listed])
    blocked = run_locale(workspace, "pull", "--publish")
    assert blocked.returncode == 1 and "--force" in blocked.stderr
    public = run_locale(workspace, "pull", "--publish", "--force")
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
    for command in ("push", "pull"):
        result = run_locale(workspace, command)
        assert result.returncode == 0, combined_output(result)
        assert json.loads(source.read_text()) == strings


@pytest.mark.parametrize("layout", ["flat", "modular"])
@pytest.mark.parametrize("deletion", ["pending", "tombstone"])
def test_push_rejects_deleted_cached_keys(workspace, api_base_url, admin_client, layout, deletion):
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
    result = run_locale(workspace, "push")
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
    write_json(source, {"gone": "Local edit", "fresh": "Must not upload"})
    full = run_locale(workspace, "push", "--force")
    assert full.returncode == 1, combined_output(full)
    draft = admin_client.get(f"/api/projects/{project.id}/export", params={"layout": "flat"}).json()
    assert "fresh" not in draft["vi"]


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
    result = run_locale(workspace, "push")
    assert result.returncode == 1, combined_output(result)
    assert "does not match" in combined_output(result)
    detail = admin_client.get(f"/api/projects/{flat_project.id}/strings/{row['id']}").json()
    assert detail["source_text"] == "Xin chào"
    assert json.loads(source.read_text()) == {"hello": "English local"}
    assert not (workspace / ".x-locale/push-index.json").exists()


def test_invalid_modular_source_is_not_overwritten_by_push(
    workspace, api_base_url, admin_client, modular_project
):
    valid = _workspace(workspace, api_base_url, modular_project)
    write_json(valid, {"valid": "Valid"})
    bad = workspace / "locales/bad/vi.json"
    bad.parent.mkdir()
    text = '[{"local_only":"Unuploaded work"}]'
    bad.write_text(text)
    result = run_locale(workspace, "push")
    assert result.returncode == 1, combined_output(result)
    assert "bad/vi.json" in combined_output(result)
    assert bad.read_text() == text
    assert admin_client.get(f"/api/projects/{modular_project.id}/strings").json()["items"] == []
    assert admin_client.get(f"/api/projects/{modular_project.id}/modules").json() == []


@pytest.mark.parametrize("deletion", ["pending", "tombstone"])
def test_push_respects_module_scoped_deleted_keys(workspace, api_base_url, admin_client, deletion):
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
    result = run_locale(workspace, "push")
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

    # The actual deleted identity must still block the whole push.
    write_json(workspace / "locales/home/vi.json", {"title": "Must not restore"})
    index = workspace / ".x-locale/push-index.json"
    before = index.read_bytes()
    rejected = run_locale(workspace, "push")
    assert rejected.returncode == 1, combined_output(rejected)
    assert "home/title" in combined_output(rejected)
    assert index.read_bytes() == before
    assert not (workspace / ".x-locale/push-index.pending").exists()


@pytest.mark.parametrize("layout", ["flat", "modular"])
def test_separate_public_pull_preserves_draft_and_detects_concurrent_edits(
    workspace, api_base_url, admin_client, layout
):
    project = create_test_project(admin_client, layout=layout)
    source = _workspace(workspace, api_base_url, project)
    write_json(source, {"title": "Live"})
    assert run_locale(workspace, "push").returncode == 0
    endpoint = f"/api/projects/{project.id}/strings"
    row = admin_client.get(endpoint).json()["items"][0]
    publish_strings(admin_client, project.id, [row["id"]])
    write_json(source, {"title": "New draft"})
    args = ("pull", "--publish", "--output-dir", "build")
    preview = run_locale(workspace, *args, "--dry-run", "--json")
    assert preview.returncode == 0, combined_output(preview)
    assert json.loads(preview.stdout)["summary"]["base_touched"]
    assert not (workspace / "build").exists()
    assert admin_client.get(endpoint).json()["items"][0]["source_text"] == "Live"
    assert run_locale(workspace, "push").returncode == 0
    public = run_locale(workspace, *args)
    assert public.returncode == 0, combined_output(public)
    built = workspace / "build" / source.relative_to(workspace / "locales")
    assert json.loads(built.read_text())["title"] == "Live"
    assert json.loads(source.read_text())["title"] == "New draft"
    assert "Nothing to push" in run_locale(workspace, "push").stdout
    assert admin_client.get(endpoint).json()["items"][0]["source_text"] == "New draft"
    admin_client.patch(
        f"{endpoint}/{row['id']}", json={"source_text": "Elsewhere"}
    ).raise_for_status()
    assert "Nothing to push" in run_locale(workspace, "push").stdout
    write_json(source, {"title": "Edited here"})
    conflict = run_locale(workspace, "push", "--json")
    assert conflict.returncode == 5, combined_output(conflict)
    assert admin_client.get(endpoint).json()["items"][0]["source_text"] == "Elsewhere"
    assert json.loads(source.read_text())["title"] == "Edited here"


def test_interactive_push_resolves_groups_against_live_drafts(
    workspace, api_base_url, admin_client, flat_project
):
    project = flat_project
    source = _workspace(workspace, api_base_url, project)
    for key in ("a", "b", "c"):
        create_string(admin_client, project.id, key=key, source_text="remote " + key)
    write_json(source, {"a": "local a", "b": "local b", "c": "local c", "new": "unsynced"})

    # A real terminal exercises raw input and terminal restoration.
    master, slave = pty.openpty()
    original = termios.tcgetattr(slave)
    try:
        with subprocess.Popen(
            ["node", str(REPO_ROOT / "cli-js/dist/loc.js"), "push"],
            cwd=workspace,
            stdin=slave,
            stdout=slave,
            stderr=slave,
        ) as child:
            try:
                output = bytearray()
                deadline = time.monotonic() + 15
                while b"Enter Review" not in output:
                    assert time.monotonic() < deadline and child.poll() is None, output
                    if select.select([master], [], [], 0.2)[0]:
                        output.extend(os.read(master, 4096))
                # Select a+b for remote, keep c locally, then review and confirm.
                os.write(master, b" \x1b[B rl\r\r")
                assert child.wait(timeout=15) == 0
                assert termios.tcgetattr(slave) == original
            finally:
                if child.poll() is None:
                    child.kill()
    finally:
        os.close(slave)
        os.close(master)

    expected = {"a": "remote a", "b": "remote b", "c": "local c", "new": "unsynced"}
    assert json.loads(source.read_text()) == expected
    export = admin_client.get(f"/api/projects/{project.id}/export", params={"stage": "draft"})
    assert export.json()["vi"] == expected
    assert "Nothing to push" in run_locale(workspace, "push").stdout
