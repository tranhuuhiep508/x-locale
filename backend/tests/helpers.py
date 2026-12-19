"""Shared test helpers for backend API integration tests."""

from __future__ import annotations

import hashlib
import json


def source_versions(client, root, layout="modular"):
    response = client.get(
        f"{root}/export",
        params={"layout": layout, "stage": "draft", "locale": "vi", "source_versions": True},
    )
    assert response.status_code == 200, response.text
    return response.json()["source_versions"]


def checked_payload(client, root, payload, previous):
    layout = "modular" if "modules" in payload else "flat"
    versions = source_versions(client, root, layout)
    return reviewed_payload(payload, previous, versions)


def reviewed_payload(payload, previous, versions):
    """Build the CLI request from the draft values reviewed by a test."""
    keys = list(payload.get("strings", {}))
    for slug, maps in payload.get("modules", {}).items():
        keys.extend(f"{slug}/{key}" for key in maps["vi"])
    return {
        **payload,
        "base_language": "vi",
        "expected_sources": {
            key: {
                **versions[key],
                "source_hash": hashlib.sha256(previous[key].encode()).hexdigest(),
            }
            if key in previous
            else None
            for key in keys
        },
    }


def make_project(client, name="Test Project", targets=None, layout="modular"):
    r = client.post(
        "/api/projects",
        json={
            "name": name,
            "base_language": "vi",
            "target_languages": targets or ["en"],
            "layout": layout,
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


def preview_publish(client, project_id, string_ids=None, filt=None):
    body: dict = {}
    if string_ids is not None:
        body["string_ids"] = string_ids
    if filt is not None:
        body["filter"] = filt
    r = client.post(f"/api/projects/{project_id}/strings/publish-preview", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def publish_strings(client, project_id, string_ids):
    preview = preview_publish(client, project_id, string_ids=string_ids)
    r = client.post(
        f"/api/projects/{project_id}/strings/batch",
        json={
            "action": "publish",
            "string_ids": string_ids,
            "fingerprint": preview["fingerprint"],
        },
    )
    assert r.status_code == 200, r.text
    return r.json()


def json_upload(payload: dict, name: str = "vi.json"):
    return {"file": (name, json.dumps(payload).encode(), "application/json")}


_make_project = make_project
_json_upload = json_upload
_publish_strings = publish_strings

