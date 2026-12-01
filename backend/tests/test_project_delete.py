"""Project deletion uses SQL ON DELETE CASCADE in constant queries and respects the import lock."""

from __future__ import annotations

import uuid
from contextlib import contextmanager

from sqlalchemy import event, select

from app.models import (
    Activity,
    ApiKey,
    Job,
    JobStatus,
    Module,
    Project,
    ProjectMember,
    StringEntry,
    StringTag,
    Tag,
    Translation,
)
from app.services.import_lock import acquire_import_lock
from tests.helpers import make_project, publish_strings


@contextmanager
def sql_statements(engine):
    statements: list[str] = []

    def record(_conn, _cursor, statement, _parameters, _context, _many):
        statements.append(" ".join(statement.lower().split()))

    event.listen(engine, "before_cursor_execute", record)
    try:
        yield statements
    finally:
        event.remove(engine, "before_cursor_execute", record)


def _seed_project(client, session_factory, name: str, string_count: int) -> dict:
    project = make_project(client, name)
    pid = project["id"]
    module = client.post(
        f"/api/projects/{pid}/modules",
        json={"slug": "common", "name": "Common"},
    )
    assert module.status_code == 201, module.text
    module_id = module.json()["id"]

    tag = client.post(f"/api/projects/{pid}/tags", json={"name": "ui"})
    assert tag.status_code == 201, tag.text
    tag_id = tag.json()["id"]

    string_ids: list[str] = []
    for i in range(string_count):
        res = client.post(
            f"/api/projects/{pid}/strings",
            json={
                "key": f"key_{i}",
                "source_text": f"Source {i}",
                "module_id": module_id,
                "tag_ids": [tag_id],
                "translations": {"en": f"English {i}"},
            },
        )
        assert res.status_code == 201, res.text
        string_ids.append(res.json()["id"])

    if string_ids:
        publish_strings(client, pid, [string_ids[0]])

    api_key = client.post(f"/api/projects/{pid}/api-keys", json={"name": "cli"})
    assert api_key.status_code == 201, api_key.text

    with session_factory() as db:
        db.add(
            Job(
                project_id=uuid.UUID(pid),
                kind="import",
                status=JobStatus.completed,
                payload={"count": string_count},
            )
        )
        db.commit()

    return {
        **project,
        "module_id": uuid.UUID(module_id),
        "tag_id": uuid.UUID(tag_id),
        "string_ids": [uuid.UUID(sid) for sid in string_ids],
    }


def _delete_project(client, project_ref: str, confirm_slug: str):
    return client.request(
        "DELETE",
        f"/api/projects/{project_ref}",
        json={"confirm_slug": confirm_slug},
    )


def test_delete_project_uses_constant_sql_without_orm_loads_or_throwaway_activities(
    client, database_engine, session_factory
):
    small = _seed_project(client, session_factory, "Small Doomed", string_count=2)
    large = _seed_project(client, session_factory, "Large Doomed", string_count=15)
    survivor = _seed_project(client, session_factory, "Survivor", string_count=2)

    with sql_statements(database_engine) as small_sql:
        resp = _delete_project(client, small["id"], small["slug"])
    assert resp.status_code == 204, resp.text

    with sql_statements(database_engine) as large_sql:
        resp = _delete_project(client, large["id"], large["slug"])
    assert resp.status_code == 204, resp.text

    assert len(small_sql) == len(large_sql), (
        f"Expected constant SQL statement count regardless of project size, "
        f"got {len(small_sql)} vs {len(large_sql)}"
    )
    assert not any(stmt.startswith("insert into activities") for stmt in large_sql)
    assert not any("from strings" in stmt for stmt in large_sql)
    assert not any("from translations" in stmt for stmt in large_sql)
    assert not any("from string_tags" in stmt for stmt in large_sql)
    assert not any("from activities" in stmt for stmt in large_sql)
    delete_stmts = [stmt for stmt in large_sql if stmt.startswith("delete from ")]
    assert len(delete_stmts) == 1
    assert delete_stmts[0].startswith("delete from projects ")

    with session_factory() as db:
        for doomed in (small, large):
            pid = uuid.UUID(doomed["id"])
            assert db.get(Project, pid) is None
            assert db.scalars(select(ProjectMember).where(ProjectMember.project_id == pid)).all() == []
            assert db.scalars(select(ApiKey).where(ApiKey.project_id == pid)).all() == []
            assert db.scalars(select(Module).where(Module.project_id == pid)).all() == []
            assert db.scalars(select(Tag).where(Tag.project_id == pid)).all() == []
            assert db.scalars(select(StringEntry).where(StringEntry.project_id == pid)).all() == []
            assert (
                db.scalars(
                    select(Translation).where(Translation.string_id.in_(doomed["string_ids"]))
                ).all()
                == []
            )
            assert (
                db.scalars(
                    select(StringTag).where(StringTag.string_id.in_(doomed["string_ids"]))
                ).all()
                == []
            )
            assert db.scalars(select(Activity).where(Activity.project_id == pid)).all() == []
            assert db.scalars(select(Job).where(Job.project_id == pid)).all() == []

        survivor_id = uuid.UUID(survivor["id"])
        assert db.get(Project, survivor_id) is not None
        assert (
            len(db.scalars(select(StringEntry).where(StringEntry.project_id == survivor_id)).all())
            == 2
        )


def test_delete_project_fails_fast_with_409_while_import_lock_is_held(client, session_factory):
    project = _seed_project(client, session_factory, "Busy Project", string_count=2)
    pid = uuid.UUID(project["id"])

    with session_factory() as holder:
        acquire_import_lock(holder, pid)
        resp = _delete_project(client, project["id"], project["slug"])
        assert resp.status_code == 409, resp.text
        assert resp.json() == {
            "detail": {
                "code": "import_in_progress",
                "message": "An import is already running for this project, try again when it finishes.",
            }
        }
        holder.rollback()

    assert client.get(f"/api/projects/{project['id']}").status_code == 200

    resp = _delete_project(client, project["id"], project["slug"])
    assert resp.status_code == 204, resp.text
    assert client.get(f"/api/projects/{project['id']}").status_code == 404


def test_delete_project_with_duplicate_keys_across_modules_succeeds(client, session_factory):
    created = client.post(
        "/api/projects",
        json={
            "name": "Duplicate Keys Doomed",
            "base_language": "vi",
            "target_languages": ["en"],
            "layout": "modular",
            "allow_duplicate_keys": True,
        },
    )
    assert created.status_code == 201, created.text
    project = created.json()
    pid = project["id"]

    mod_a = client.post(
        f"/api/projects/{pid}/modules", json={"slug": "auth", "name": "Auth"}
    ).json()["id"]
    mod_b = client.post(
        f"/api/projects/{pid}/modules", json={"slug": "home", "name": "Home"}
    ).json()["id"]

    s_a = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "title", "source_text": "Auth title", "module_id": mod_a},
    )
    assert s_a.status_code == 201, s_a.text
    s_b = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "title", "source_text": "Home title", "module_id": mod_b},
    )
    assert s_b.status_code == 201, s_b.text
    s_unassigned = client.post(
        f"/api/projects/{pid}/strings",
        json={"key": "title", "source_text": "Unassigned title", "module_id": None},
    )
    assert s_unassigned.status_code == 201, s_unassigned.text
    publish_strings(client, pid, [s_a.json()["id"], s_b.json()["id"]])

    resp = _delete_project(client, pid, project["slug"])
    assert resp.status_code == 204, resp.text

    with session_factory() as db:
        project_id = uuid.UUID(pid)
        assert db.get(Project, project_id) is None
        assert db.scalars(select(StringEntry).where(StringEntry.project_id == project_id)).all() == []
        assert db.scalars(select(Module).where(Module.project_id == project_id)).all() == []

