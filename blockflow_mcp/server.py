"""The FastMCP layer: a thin wrapper that registers each tool group.

Adding a tool group (``tools_characters`` is the example to copy): write ``tools_<group>.py`` with
functions decorated by ``client.tool(...)`` and a ``TOOLS`` list, then add the
module to ``TOOL_GROUPS``. Tools reach the backend through
``client.get_client()`` and take references through
``references.normalize_references``.
"""

import asyncio
import atexit
import io
import os
import sys
import threading
from types import ModuleType
from typing import Any, TextIO

from blockflow_mcp import (
    tools_account,
    tools_catalog,
    tools_characters,
    tools_comfyui,
    tools_generation,
    tools_jobs,
    tools_runs,
)
from blockflow_mcp.argument_errors import argument_error
from blockflow_mcp.client import add_mcp_budget

SERVER_NAME = "blockflow-studio"

INSTRUCTIONS = """\
BlockFlow Studio generates images and videos through the user's own Kie and
PiAPI accounts, and runs ComfyUI workflows on their own RunPod pod, via the
BlockFlow Studio app running on this computer.

Workflow: list_models -> get_model (prompt rules, references, durations,
resolutions, settings) -> estimate_cost -> generate (wait=true, or
wait_for_jobs later). Results are saved in the app's output folder and appear
as runs on the Artifacts page.

generate SPENDS THE USER'S PROVIDER CREDITS. Estimate first, pass
max_cost_usd, and only run what the user asked for. cancel_job may not stop
the provider from billing. Never call generate again after a result that
carries a job_id, even an error: the job exists, so follow it with
job_status or wait_for_jobs. After a submit error that says the job may have
been created, check list_jobs (source "mcp") before trying again.

generate_batch runs 1 to 20 generations with one model and settings, and a
prompt, references, character and label per item. It SPENDS THE USER'S
PROVIDER CREDITS for every item: max_cost_usd caps each item and
max_total_cost_usd the whole batch. Either every job is created or none. Never
call it again after a result that carries a batch_id: check
list_jobs(batch_id=...) first.

Every result has mcp_budget: "not_set" (the user set no limits), the user's
hour, day and month limits in US dollars (limit_usd, spent_usd, remaining_usd,
resets_at; spent_usd includes jobs still running), or "unavailable" (it could
not be read). The app refuses a generation that does not fit every limit, or
that has no cost estimate while a limit is set, before anything is sent. Only
the user can change the limits, in the app's Settings.

ComfyUI is separate from the models above: list_comfyui_workflows ->
check_comfyui_workflow -> ask the user -> run_comfyui_workflow, then the same
job tools. It USES THE USER'S RUNPOD POD, which bills by time while it is on.
There is no estimate, and no cost cap or mcp_budget covers it. Ask before
EVERY run, and set user_approved only after a yes to that run. Never run a
workflow again after a result that carries a job_id.

For generate and generate_batch, only these modes exist: text_to_image, image_to_image, text_to_video,
image_to_video, omni_reference_to_video. References are image, video or audio
files given as an absolute path, an /outputs/... app path, a public http(s)
URL, or a saved character's file. Sound is one kind, audio (a voice is an
audio clip): it is sent to the model as audio and the prompt says what to do
with it.

In image_to_video, give the starting image "role": "first_frame" and leave out
all other references except an ending image ("role": "last_frame", if the
model allows one). For other references use omni_reference_to_video.

A refused call says what was wrong and how to fix it: fix that before calling
again. Pass only the arguments a tool lists.

Characters are named people or subjects kept on the app's Characters page, each
with image, video and audio files. list_characters and get_character read them;
create_character makes a new one (a name and a face image, plus an optional
description and more files). Only create one the user asked for; characters
cannot be edited or deleted here. Pass generate's `character` to link the
result to a character in any mode; it only links. In generate references use
{kind: "image", character: "<name or id>"} for the default face,
{kind: "audio", character: ...} for the default audio, and
{kind: "video" | "audio" | "image", character: ..., media:
"<file label or media id>"} for a specific file."""

TOOL_GROUPS: list[ModuleType] = [tools_catalog, tools_generation, tools_jobs, tools_account, tools_runs,
                                 tools_characters, tools_comfyui]


def tool_functions() -> list[Any]:
    return [fn for group in TOOL_GROUPS for fn in group.TOOLS]


def build_server() -> Any:
    from fastmcp import FastMCP
    from fastmcp.exceptions import ValidationError
    from fastmcp.server.middleware import Middleware
    from fastmcp.tools import ToolResult

    class ArgumentErrors(Middleware):
        """Answers a call FastMCP refused for its arguments like any other
        refusal. The tool never ran: tools turn their own errors into results."""

        async def on_call_tool(self, context: Any, call_next: Any) -> Any:
            try:
                return await call_next(context)
            except ValidationError as exc:
                problems = getattr(exc.__cause__, "errors", None)
                found = await mcp.get_tool(context.message.name)
                if problems is None or found is None:
                    raise
                result = argument_error(context.message.name, found.parameters,
                                        problems(include_url=False, include_context=False, include_input=False))
                # The budget is read over HTTP, so not on the event loop.
                return ToolResult(structured_content=await asyncio.to_thread(add_mcp_budget, result))

    mcp = FastMCP(SERVER_NAME, instructions=INSTRUCTIONS, middleware=[ArgumentErrors()])
    for fn in tool_functions():
        mcp.tool(fn, annotations=getattr(fn, "mcp_annotations", None))
    return mcp


def relay_stdin(source_fd: int, stop: threading.Event) -> TextIO:
    """A text stream that carries everything read from ``source_fd`` and sets
    ``stop`` when ``source_fd`` reaches its end (the client closed stdin).

    The stdio transport reads ``sys.stdin``; giving it this relay is how the
    server learns that its client is gone even while a tool (a long
    ``wait_for_jobs``) is still running, which the transport alone only
    notices after that tool returns."""
    read_fd, write_fd = os.pipe()

    def pump() -> None:
        try:
            while True:
                block = os.read(source_fd, 64 * 1024)
                if not block:
                    break
                view = memoryview(block)
                while view:
                    view = view[os.write(write_fd, view):]
        except OSError:
            pass
        finally:
            stop.set()
            os.close(write_fd)

    threading.Thread(target=pump, name="stdin-relay", daemon=True).start()
    return io.TextIOWrapper(io.BufferedReader(io.FileIO(read_fd, "rb")), encoding="utf-8")


def main() -> None:
    from blockflow_mcp import tools_jobs

    atexit.register(tools_jobs.STOP.set)
    sys.stdin = relay_stdin(sys.stdin.fileno(), tools_jobs.STOP)
    build_server().run()
