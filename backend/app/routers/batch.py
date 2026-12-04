"""Batch operations on strings."""

from __future__ import annotations

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query

from app.auth import ProjectAccess
from app.database import DbSession
from app.models import Project
from app.schemas import (
    BatchRequest,
    BatchResult,
    CliPushBatchOut,
    CliPushPublishRequest,
    PublishPreviewEntriesOut,
    PublishPreviewRequest,
)
from app.services.publish_preview import (
    cli_push_batch,
    list_publish_preview_entries,
    save_cli_push_batch,
)
from app.services.strings import apply_batch

router = APIRouter(prefix="/projects/{project_id}", tags=["batch"])


def _review_project(project: ProjectAccess, db: DbSession) -> Project:
    project_id = project.id
    # Authorization has already used the session. Start a fresh transaction so
    # scope resolution, fingerprinting, and page hydration share one snapshot.
    db.rollback()
    db.connection(execution_options={"isolation_level": "REPEATABLE READ"})
    current = db.get(Project, project_id, populate_existing=True)
    if current is None:
        raise HTTPException(404, detail="Project not found")
    return current


ReviewProject = Annotated[Project, Depends(_review_project)]


@router.get("/cli-push-batches/{batch_id}")
def get_cli_push_batch(
    batch_id: UUID,
    project: ReviewProject,
    db: DbSession,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=200)] = 200,
) -> CliPushBatchOut:
    return cli_push_batch(db, project, batch_id, page=page, page_size=page_size)


@router.post("/strings/publish-preview", response_model=PublishPreviewEntriesOut)
def publish_preview(
    payload: PublishPreviewRequest,
    project: ReviewProject,
    db: DbSession,
) -> PublishPreviewEntriesOut:
    return list_publish_preview_entries(db, project, payload)


@router.post("/strings/batch", response_model=BatchResult)
def batch_strings(
    payload: BatchRequest,
    project: ProjectAccess,
    db: DbSession,
) -> BatchResult:
    return apply_batch(db, project, payload)


@router.post("/cli-push-batches/{batch_id}/publish")
def complete_cli_push_batch(
    batch_id: UUID, payload: CliPushPublishRequest, project: ProjectAccess, db: DbSession
) -> BatchResult:
    return save_cli_push_batch(db, project, batch_id, payload, publish=True)


@router.post("/cli-push-batches/{batch_id}/draft")
def save_cli_push_draft(
    batch_id: UUID, payload: CliPushPublishRequest, project: ProjectAccess, db: DbSession
) -> BatchResult:
    return save_cli_push_batch(db, project, batch_id, payload, publish=False)
