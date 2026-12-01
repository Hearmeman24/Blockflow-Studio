"""HTTP routes for Remote ComfyUI.

  GET    /api/remote-comfyui/connection  -> {ok, connection: {status, configured, label, key}}
  PUT    /api/remote-comfyui/connection  {"url"} -> as GET | 422 validation
  DELETE /api/remote-comfyui/connection  -> as GET
  GET    /api/remote-comfyui/workflows   -> {ok, pod, incomplete, workflows: [metadata], skipped: [{path, reason}]}
  GET    /api/remote-comfyui/workflows/{id}/readiness
         -> {ok, readiness: {workflow_id, status, missing: [{kind, name, where}], message,
                             pod, digest, loras: [name] or null, loras_truncated}}
  POST   /api/remote-comfyui/runs
         {"workflow_id", "inputs": {name: text, or one /outputs/ path}, "settings": {name: value},
          "loras"?: [{"name", "strength"}], "client_request_id"?, "pod"?, "digest"?,
          "source"?: "pipeline" (the default) or "mcp", "label"?, "character_id"?} -> {ok, job}
         The label and character are for the run that backend/mcp_runs.py saves for an MCP job.
         422 validation, with `issues` whose field is "inputs.<name>", "settings.<name>",
         "loras", "loras.<index>.name" or "loras.<index>.strength";
         409 not_ready, with `readiness`; 409 conflict; 409 changed, when `pod` or
         `digest` is not what this submit checked. A refusal makes no job.
         A null or absent seed is a random one. The job is followed and
         cancelled at /api/jobs (backend/job_routes.py).
  POST   /api/remote-comfyui/runs/validate
         the body of POST /runs (client_request_id is ignored), plus "pending_inputs"?: [name],
         the inputs that may be missing because an earlier block makes them
         -> {ok, readiness}, or exactly the errors of POST /runs. The same checks, and no job.

``pod`` and ``key`` are the pod's key (``connection.Pod.key``), ``digest`` is
the manifest's. ``incomplete``: an unread file may hold another workflow.

Errors are {ok: false, error, kind}. The workflow and run routes answer 409
``not_configured`` or ``invalid_connection`` without a usable connection. The
list answers 504 ``timeout`` or 502 (``client.ERROR_MESSAGES``) when the pod
cannot be read; readiness reports that as its ``cannot_connect`` status.

No reply carries the pod's URL or a workflow's graph. Work that waits on the
pod runs in the thread pool.
"""
from __future__ import annotations

import json
from collections.abc import Callable
from typing import Any

from fastapi import APIRouter, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from backend.remote_comfyui import connection, discovery, readiness, service
from backend.remote_comfyui.client import PodClient, PodError
from backend.statuses import RemoteConnectionStatus

router = APIRouter(prefix="/api/remote-comfyui", tags=["remote-comfyui"])

_STATUS_BY_KIND = {"validation": 422, "not_configured": 409, "invalid_connection": 409, "not_ready": 409,
                   "conflict": 409, "changed": 409, "timeout": 504}


def _error(kind: str, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"ok": False, "error": message, "kind": kind, **extra},
                        status_code=_STATUS_BY_KIND.get(kind, 502))


def _connection() -> JSONResponse:
    return JSONResponse({"ok": True, "connection": connection.public(connection.load())})


def _no_pod(status: RemoteConnectionStatus) -> JSONResponse:
    if status is RemoteConnectionStatus.INVALID:
        return _error("invalid_connection", service.INVALID_CONNECTION)
    return _error("not_configured", service.NOT_CONFIGURED)


@router.get("/connection")
def get_connection() -> JSONResponse:
    return _connection()


@router.put("/connection")
async def put_connection(request: Request) -> JSONResponse:
    try:
        body = json.loads(await request.body())
    except (ValueError, RecursionError):
        body = None
    # Never echo the body: it holds the pod's address.
    if not isinstance(body, dict) or not isinstance(body.get("url"), str):
        return _error("validation", 'Send the pod\'s address as JSON: {"url": "..."}.')
    try:
        await run_in_threadpool(connection.save, body["url"])
    except connection.InvalidPodUrl as err:
        return _error("validation", str(err))
    return await run_in_threadpool(_connection)


@router.delete("/connection")
def delete_connection() -> JSONResponse:
    connection.clear()
    return _connection()


# These two are plain functions, so FastAPI runs them in its thread pool.

@router.get("/workflows")
def list_workflows() -> JSONResponse:
    saved = connection.load()
    if saved.pod is None:
        return _no_pod(saved.status)
    try:
        found = discovery.discover(PodClient(saved.pod, service.transport))
    except PodError as err:
        return _error(err.kind, err.message)
    return JSONResponse({
        "ok": True,
        "pod": saved.pod.key,
        "incomplete": found.incomplete,
        "workflows": list(found.workflows),
        "skipped": [{"path": s.path, "reason": s.reason} for s in found.skipped],
    })


@router.get("/workflows/{workflow_id}/readiness")
def workflow_readiness(workflow_id: str) -> JSONResponse:
    saved = connection.load()
    if saved.pod is None:
        return _no_pod(saved.status)
    result = readiness.check(PodClient(saved.pod, service.transport), workflow_id)
    return JSONResponse({"ok": True, "readiness": result.public(workflow_id)})


async def _run_request(request: Request, work: Callable[[Any], dict[str, Any]], result: str) -> JSONResponse:
    try:
        payload = json.loads(await request.body())
    except (ValueError, RecursionError):
        payload = None  # refused below, and never echoed
    try:
        done = await run_in_threadpool(work, payload)
    except service.RunRefused as err:
        extra: dict[str, Any] = {"issues": err.issues}
        if err.readiness is not None:
            extra["readiness"] = err.readiness
        return _error(err.kind, err.message, **extra)
    return JSONResponse({"ok": True, result: done})


@router.post("/runs")
async def start_run(request: Request) -> JSONResponse:
    return await _run_request(request, service.submit, "job")


@router.post("/runs/validate")
async def validate_run(request: Request) -> JSONResponse:
    return await _run_request(request, service.validate, "readiness")
