# AGENTS.md: BlockFlow Studio

**What this is.** BlockFlow Studio is a local app for building left-to-right
pipelines of blocks that generate images and videos with the user's own Kie and
PiAPI API keys, or with labelled workflows on their own ComfyUI pod on RunPod.
A FastAPI backend and a Next.js frontend run on the user's
computer, and an MCP server lets an AI agent generate through the same app.

This file is the source of truth for coding agents. It is beta software: expect
bugs, and report them (see [Beta status](#beta-status)).

## Quick facts

| | |
|---|---|
| Languages | Python 3.12+, TypeScript 5 (React/TSX) |
| Backend | FastAPI `>=0.115` (locked 0.136.1), uvicorn `>=0.30` (locked 0.47.0), SQLite; `pyproject.toml`, `uv.lock`. The app runs on the locked versions: `uv run app.py` uses the project environment, and `app.py` declares no inline script dependencies (`tests/test_app_locked_env.py`) |
| Frontend | Next.js 16.1.6, React 19.2.3, Tailwind CSS 4, shadcn/ui, Vitest 4, ESLint 9; `frontend/package.json` |
| Tooling | [uv](https://docs.astral.sh/uv/) for Python, Node.js `>=22.14.0` with npm, ruff, pytest |
| Entry points | `app.py` (starts both servers), `backend/main.py` (FastAPI app), `frontend/src/app/` (pages), `mcp_server.py` (MCP, stdio) |
| Ports | frontend `47300`, backend `47301`; override with `FRONTEND_PORT` / `BACKEND_PORT`. Both listen on `127.0.0.1`; `BLOCKFLOW_ALLOWED_ORIGINS` (environment or the repository `.env`) or a stored `allowed_origins` preference with at least one origin makes both listen on every IPv4 address, for use from another device (the backend too: uploads, character files, Video FX and the updater call its port directly, `lib/backend-url.ts`). Example: `BLOCKFLOW_ALLOWED_ORIGINS=http://192.168.1.20:47300 uv run app.py`. Anyone on the same network can then open the app and see generated files; the backend accepts changes only from the listed origins. Decided at each start of either server (a restart applies a change) by `frontend_host` in `backend/app_update/launcher_protocol.py`, which reads that one preference read-only |
| User data | settings database (keys), jobs, runs, flows. Default: macOS `~/Library/Application Support/BlockFlow Studio`, Windows `%LOCALAPPDATA%\BlockFlow Studio`, Linux `$XDG_DATA_HOME/blockflow-studio` or `~/.local/share/blockflow-studio`. `BLOCKFLOW_DATA_DIR` (or `BLOCKFLOW_HOME`) overrides it. |
| Output folder | `<user data>/output` unless the user chose another in the Welcome dialog or in Settings, then Files & history |
| Providers | Kie and PiAPI, described by the capability ledger in `backend/byok/` |
| Remote ComfyUI | Labelled workflows on the user's own RunPod pod, through its proxy address (`backend/remote_comfyui/`). It is separate from the ledger: no API key, cost estimate, budget or pod control. MCP runs one only with the user's yes (`blockflow_mcp/tools_comfyui.py`). The pod bills until the user stops it on RunPod |
| Repository | `Hearmeman24/Blockflow-Studio` (also in `package.json` and `backend/app_update/settings.py`; `tests/test_repo_identity.py` keeps them in step) |

## Set up BlockFlow Studio for a user

Follow this when a person says "set up BlockFlow for me". Run the commands from
the repository root. Steps 1 to 6 are free; step 7 spends the user's credits and
needs their explicit yes.

1. **Check prerequisites.** `python3 scripts/doctor.py` (Windows: `py
   scripts\doctor.py`). It uses only the standard library, so it runs before
   anything is installed.
   *Success:* no `fail` among `git`, `uv`, `python`, `node`, `npm`. For each
   `fail`, give the user the printed `fix` (install uv, Node.js 22.14+, or
   `uv python install 3.12`). Do not install system software without asking.
2. **Start the app.** `uv run app.py` from the repository root, as a
   long-running background process (keep it running; it opens a browser unless
   `BLOCKFLOW_NO_OPEN=1`). uv runs it in the project environment (`.venv`,
   synced from `uv.lock` without the dev extras), so the app runs on the locked
   versions; from another folder it stops and says where to start it. On the
   first start it installs what is missing before the servers start (`npm ci`
   in `frontend/`, the block codegen, the production build of the web
   interface and a FastMCP download, one line each), which can take a few
   minutes. Later starts rebuild only after an install, an update, a frontend
   or block change, or another `BACKEND_PORT`. If an install step or the build
   fails it stops with a readable error and the command to retry; `uv run
   python scripts/setup.py` repairs the install. Wait for `[app] Ready at`,
   then run `uv run python scripts/doctor.py --expect-running` (during a build
   it reports `backend` and `frontend` as `warn`, "being built", not `fail`;
   do not start a second copy).
   *Success:* `backend` and `frontend` are `ok`; the app answers at
   <http://localhost:47300>. If either server stops on its own, `app.py`
   prints an `[app]` line naming it and its exit code and exits with code 1;
   run `python3 scripts/doctor.py`, then start it again. Ctrl+C (one or more),
   SIGTERM or SIGHUP stops both servers and exits 0, even with a page open: a
   server that has not exited 5 seconds later is killed with its process group.
3. **The user enters their key.** Tell the user to open
   <http://localhost:47300> and enter a Kie and/or PiAPI key in the Welcome
   dialog, or later in **Settings, then API keys**. Never ask for a key in chat,
   never read it, and never put it in a file, environment variable or command.
   If the user pastes a key into the chat anyway, do not use it: ask them to
   enter it in the app and suggest they rotate it.
4. **Confirm a provider is configured.** `uv run python scripts/doctor.py`.
   *Success:* `providers` says `Key saved for: Kie` (or PiAPI). The doctor reads
   `GET /api/providers/catalog`, which reports only `configured: true/false`,
   never the key. `balances` `ok` means the key works.
5. **Register the MCP server** (server name `blockflow-studio`). Claude Code,
   from the repository root:

   ```bash
   claude mcp add blockflow-studio -- uv run --directory "$(pwd)" --with "fastmcp~=4.2.3" mcp_server.py
   ```

   (PowerShell: `"${PWD}"`. Add `--scope user` to use it from any folder. If the
   app runs on another port, add `-e BLOCKFLOW_URL=http://127.0.0.1:<port>`
   before `--`; `scripts/setup.py` prints the line for the current
   `BACKEND_PORT`. FastMCP is not in `uv.lock`; `fastmcp~=4.2.3`, the tested
   release line, is `FASTMCP_REQUIREMENT` in `scripts/doctor.py`.) Any other
   MCP client, with the absolute path filled in:

   ```json
   {"mcpServers": {"blockflow-studio": {
     "command": "uv",
     "args": ["run", "--directory", "/absolute/path/to/Blockflow-Studio", "--with", "fastmcp~=4.2.3", "mcp_server.py"],
     "env": {"BLOCKFLOW_URL": "http://127.0.0.1:47301"}}}}
   ```

   *Success:* `claude mcp list` shows `blockflow-studio` as connected. The
   client loads new servers at the start of a session, so the user may need to
   restart it (Claude Code: start a new session) before the tools appear.
6. **Verify the MCP connection with read-only tools.** Call `list_models` with
   `{"mode": "text_to_image"}` and `get_balances`.
   *Success:* `ok: true`, and at least one model has a provider with
   `available: true`.
7. **Run one test generation (costs money; ask first).**
   - For each available `text_to_image` model and provider, call `estimate_cost`
     with `{"provider", "model", "mode": "text_to_image", "prompt": "a red apple
     on a wooden table, soft studio light"}`. Skip results with `estimate:
     null`. Pick the lowest `usd`.
   - Tell the user the model, provider and estimated cost in US dollars, and ask
     for an explicit yes. Without one, stop here: setup is done.
   - Call `generate` with the same arguments plus `"wait": true`,
     `"label": "Setup test"` and `"max_cost_usd"` = the estimate times 1.25,
     rounded up to the next cent.
   - *Success:* `job.status` is `COMPLETED`. Show the user `outputs[0].file_path`
     and tell them the run is on the **Artifacts** page
     (<http://localhost:47300/artifacts>, filter Source, MCP), where
     **Restore** opens it as a pipeline. `job.cost` is the provider's actual
     charge.

**The three most likely failures**

| Symptom | Fix |
|---|---|
| `uv run app.py` exits 1 with "Port … is already in use", or doctor: `backend_port` or `frontend_port` `fail` (the message says whether it is another program, another BlockFlow copy, or this app failing), often the original BlockFlow app | Stop the other program, or start this one with `BACKEND_PORT=48001 FRONTEND_PORT=48000 uv run app.py` and register the MCP server with `-e BLOCKFLOW_URL=http://127.0.0.1:48001`. |
| MCP tools missing, or every tool returns `error.kind: "backend_unreachable"` | The app must be running (step 2), and the client must be restarted after `claude mcp add`. Check `claude mcp list`; the `--directory` path must be the absolute repository path. |
| `generate` refuses with `auth`, `unknown_cost`, `over_budget` or a `budget_...` error | `auth`: no key for that provider, back to step 3. `unknown_cost`: pick a model with an estimate; when the error names a reference video's length, use a local file and check that ffprobe is installed. `over_budget`: the cap is below the estimate; ask the user before raising it. `budget_exceeded`, `budget_unknown_cost`, `budget_unavailable`: the user's MCP budget blocked it (`backend/mcp_budget.py`); only the user changes it, in the app. |

## Commands

| Command | When |
|---|---|
| `uv run app.py` | Run the app (backend :47301, frontend :47300): the production web interface on the Next.js standalone server, built first when its stamp is missing or stale (`backend/app_update/frontend_build.py`). The launcher and the build set `NEXT_TELEMETRY_DISABLED=1`. |
| `uv run app.py --dev` | The Next.js development server instead (`npm run dev`, also `BLOCKFLOW_DEV=1`): hot reload and errors in the page, about 1.5 to 2 GB of memory against about 115 MB built. For working on blocks or the app. |
| `uv run app.py --packaged` | Serve the existing build as it is; never installs or builds (also `BLOCKFLOW_PACKAGED=1`). Stops with exit 1 when there is no build; warns when it is stale. |
| `python3 scripts/doctor.py [--json] [--expect-running]` | Health check; read-only, no keys in the output. `--json` for bug reports. |
| `uv run python scripts/setup.py [--check]` | Install or repair everything, idempotently, including the Python dev tools for tests and lint (`uv run app.py` installs only what the app needs), and the production build when it is stale. Refuses `npm ci` and the build while this checkout's app is running. |
| `uv run ruff check .` | Python lint. Before every hand-off. |
| `uv run pytest tests/ -q` | Backend tests. Focused: `uv run pytest tests/test_byok_service.py -q`. |
| `uv run --with fastmcp python -m pytest tests/test_mcp_*.py -q` | MCP tests including the FastMCP registration test (needs `--with fastmcp`; `python -m pytest`, because `.venv/bin/pytest` cannot import the overlay and skips it). |
| `npm --prefix frontend run gen:custom-blocks` | Block codegen. After adding, renaming or removing a block. |
| `npm --prefix frontend exec -- tsc --noEmit -p frontend` | Type check. |
| `npm --prefix frontend run lint` | ESLint; 0 errors required, warnings allowed. |
| `npm --prefix frontend test` | Vitest. Focused: `npm --prefix frontend test -- model-select`. |
| `npm --prefix frontend run build` | Production build (a gate). Not while the app runs from the same checkout: it deletes the build `uv run app.py` serves. It writes no stamp, so the next `uv run app.py` builds once more. |
| `uv run python tests/test_byok_catalog_fixture.py` | Regenerate the frontend catalog fixtures after a ledger change. |
| `uv run python tests/test_status_contract_fixture.py` | Regenerate the status-contract fixture after changing `backend/statuses.py`. |
| `uv run python scripts/sync_price_ledger.py` | Pull the price ledger from `Hearmeman24/blockflow-prices`. |

CI (`.github/workflows/ci.yml`) runs ruff, pytest, codegen, tsc, lint, Vitest
and the build.

## Project map

```
app.py                      installs what a fresh clone is missing, builds the web interface when its
                            build is stale (not with --dev), then starts backend + frontend;
                            the only entry point users run (BLOCKFLOW_NO_AUTO_SETUP=1 skips the install)
mcp_server.py               MCP server entry (stdio); code in blockflow_mcp/ (one module per tool group)
backend/
  main.py                   FastAPI app; mounts routers and every block sidecar at /api/blocks/<slug>
  statuses.py               every status vocabulary (jobs, runs, updater, ...) as StrEnums; stdlib only
  config.py                 user data folder and output folder resolution
  byok/                     capability ledger (catalog.py, spec.py, validation.py), provider adapters
                            (providers/), generation service, pricing, balances, /api/providers/*, /api/generation/*
  job_store.py, job_routes.py         persisted jobs, /api/jobs*
  settings_store.py, settings_routes.py  allow-listed credentials and app prefs
  characters.py, character_routes.py    Characters (one of a character's images can be its sheet)
  character_sheet.py            the sheet's default prompt and limits
  prompt_writer/            Prompt Writer LLM adapters (OpenRouter, Ollama, LM Studio, and one custom
                            OpenAI-compatible server: its key is deleted when its URL changes, and its
                            requests never follow redirects)
  remote_comfyui/           the user's own ComfyUI pod on RunPod: connection, workflow manifests and
                            their limits, readiness, runs (live progress, cancel, resume, downloads);
                            /api/remote-comfyui/*
custom_blocks/<slug>/       blocks shipped with the project: frontend.block.tsx (+ optional backend.block.py)
private_blocks/<slug>/      a user's own blocks; git-ignored, same layout
frontend/src/
  app/                      pages: generate, characters, artifacts, settings
  lib/pipeline/             registry (BlockDef, ports), runner, flow I/O and migrations
  lib/status/               the same vocabularies for the frontend, checked against the backend by a fixture
  components/pipeline/      canvas, block card; custom_blocks/_register.ts is generated
  components/byok/, lib/byok/  generation block shell, loaders, catalog client, cost
  components/ui/            shadcn primitives
prices/                     bundled price ledger
scripts/                    doctor.py, setup.py, install_steps.py (shared by setup.py and app.py),
                            sync_price_ledger.py, ...
tests/                      pytest; frontend tests sit next to their code as *.test.ts(x)
README.md, AGENTS.md        the only documentation shipped with the repository
```

## Boundaries

**Always**
- Write a failing test first for any behaviour change, run it, then implement
  (see [Engineering rules](#engineering-rules)).
- Run the relevant gates from [Commands](#commands) before saying work is done,
  and report what you ran.
- Put a user's own blocks in `private_blocks/<slug>/`, not `custom_blocks/`.
- Take model facts (limits, modes, formats, identifiers) from the capability
  ledger, and add new ones there only.
- Mock providers at the HTTP transport in tests.
- Declare a new lifecycle as described in [State machines](#state-machines).
- Keep the shipped documentation to `README.md` and `AGENTS.md`, and update
  them when a change affects what they say. Private notes go in the git-ignored
  `internal_docs/` folder; nothing the app or the tests depend on lives there.
- Estimate the cost and tell the user before anything that spends credits.

**Ask first**
- Every MCP `run_comfyui_workflow`: the pod bills by time, and no budget covers it.
- Anything that spends provider credits, including MCP `generate` and
  `generate_batch`, the generation submit routes and a pipeline run with a
  generation block.
- Adding or upgrading a dependency (Python or npm).
- Changing the saved-flow schema (`schema_version`), database tables, stored
  preference names or a stored or public status string.
- Changing a provider request shape or adapter.
- Deleting user data, or files in the output folder or user data folder.
- Pushing, tagging, releasing or publishing anything, or opening a pull request.
- Installing system software (uv, Node.js, Python).

**Never**
- Read, print, log, store or transmit an API key, or ask for one in chat; keys
  are entered by the user in the app only.
- Commit secrets, `.env` files, the settings database or `private_blocks/`.
- Call a provider from the frontend or from a block, or bypass the backend's
  provider adapters.
- Create a `docs/` or `public_docs/` directory or other documentation files in
  the repository, or link to or read from `internal_docs/` in tracked files
  (`tests/test_public_tree.py` enforces this).
- Delete, skip or weaken a failing test to make a gate pass.
- Hard-code model limits, prices or provider identifiers outside the ledgers.
- Run destructive git commands (`reset --hard`, `clean -fd`, `push --force`,
  branch deletion) on a user's checkout, or use `--no-verify`.
- Open, migrate or modify the original BlockFlow app's data folder.
- Publish to npm or any package registry: BlockFlow Studio is distributed by
  cloning the repository, and the root `package.json` is private.

## Adding a block

Where it goes: a block for **this user only** goes in `private_blocks/<slug>/`
(git-ignored, so pulling updates never touches it). A block **contributed to the
project** goes in `custom_blocks/<slug>/`. The layout is the same; a slug may
not exist in both: the codegen and the backend loader both fail loudly on a
collision instead of shadowing one side. Both scan `custom_blocks/` then
`private_blocks/` (a missing folder counts as empty) and sort by slug; a
private block's routes mount at the same `/api/blocks/<slug>/` prefix. There is
no switch: the folder is on disk or it is not.

1. Create `<dir>/<slug>/frontend.block.tsx` exporting `blockDef: BlockDef`.
2. Optionally create `<dir>/<slug>/backend.block.py` exporting `router =
   APIRouter()`; it is mounted at `/api/blocks/<slug>/`.
3. Write tests: backend with `TestClient` and `load_block_sidecars` (see
   `tests/test_block_sidecar_overlay.py`), frontend with Vitest/RTL importing
   `@/components/pipeline/custom_blocks/_register`.
4. Run `npm --prefix frontend run gen:custom-blocks`, then tsc, lint and the
   tests. Restart the app (stop it, then `uv run app.py`): the backend loads a
   new sidecar, and because every `frontend.block.tsx` is part of the build
   stamp, the start rebuilds the web interface with the block (usually under
   a minute; a block that does not compile stops the start with the compiler's
   error). While you iterate on a block, run `uv run app.py --dev` instead: the
   development server picks up frontend edits without a restart.

A complete example, verified by building it in a temporary slug (codegen, tsc,
lint, a Vitest test including cancellation, and a backend route test):

```tsx
// private_blocks/prompt_suffix/frontend.block.tsx
'use client'

import { useEffect } from 'react'
import { Input } from '@/components/ui/input'
import { BlockField } from '@/components/pipeline/block-field'
import { toText } from '@/lib/pipeline/block-utils'
import { PORT_TEXT, type BlockComponentProps, type BlockDef } from '@/lib/pipeline/registry'
import { useSessionState } from '@/lib/use-session-state'

function PromptSuffixBlock({ blockId, setOutput, registerExecute, setStatusMessage }: BlockComponentProps) {
  // Saved with the flow because 'suffix' is listed in configKeys below.
  const [suffix, setSuffix] = useSessionState(`block_${blockId}_suffix`, ', cinematic lighting')

  useEffect(() => {
    // Fresh inputs and an AbortSignal come from the runner on every run.
    registerExecute(async (inputs, signal) => {
      const prompt = toText(inputs.prompt).trim()
      if (!prompt) throw new Error('Connect a block that outputs a prompt.')
      setStatusMessage('Adding suffix…')
      const res = await fetch('/api/blocks/prompt_suffix/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, suffix }),
        signal, // Cancel stops the request; fetch then rejects with an AbortError.
      })
      const data = await res.json()
      if (!data.ok) throw new Error(data.message)
      setOutput('prompt', data.text)
    })
  })

  return (
    <BlockField label="Suffix" htmlFor={`${blockId}-suffix`}>
      <Input id={`${blockId}-suffix`} value={suffix} onChange={(e) => setSuffix(e.target.value)} />
    </BlockField>
  )
}

export const blockDef: BlockDef = {
  type: 'promptSuffix',
  label: 'Prompt Suffix',
  description: 'Append fixed text to the upstream prompt.',
  size: 'sm',
  role: 'prompt',
  canStart: false,
  inputs: [{ name: 'prompt', kind: PORT_TEXT }],
  outputs: [{ name: 'prompt', kind: PORT_TEXT }],
  configKeys: ['suffix'],
  component: PromptSuffixBlock,
}
```

```python
# private_blocks/prompt_suffix/backend.block.py
"""Prompt Suffix routes, mounted at /api/blocks/prompt_suffix."""
from __future__ import annotations

from fastapi import APIRouter, Body
from fastapi.responses import JSONResponse

router = APIRouter()


@router.post("/apply")
def apply(body: object = Body(default=None)) -> JSONResponse:
    prompt = body.get("prompt") if isinstance(body, dict) else None
    suffix = body.get("suffix", "") if isinstance(body, dict) else ""
    if not isinstance(prompt, str) or not prompt.strip() or not isinstance(suffix, str):
        return JSONResponse({"ok": False, "kind": "validation", "message": "Send {prompt, suffix} as text."},
                            status_code=422)
    return JSONResponse({"ok": True, "text": prompt.rstrip() + suffix})
```

**Shared pieces.** A block is assembled from pieces, not copies of them
(`lib/pipeline/pieces/`, `components/pipeline/pieces/`):

- **Upstream prompt:** a block that takes its prompt from a text input uses
  `useUpstreamPrompt(props, { port })` and renders `PromptField`. Together they
  give the own prompt, the "Use the upstream prompt" switch, "Uses the prompt
  from N · X", mention badges and the prompt library. Add
  `UPSTREAM_PROMPT_CONFIG_KEYS` to `configKeys`, read the prompt at run time
  with `read(inputs)`, and word an empty or too-long upstream prompt with
  `upstreamPromptIssue`.
- **Missing output:** a block with a media output adds
  `useMissingOutputWarning(blockId, kind)` to its `useHeaderWarnings` list.
- **Running badge:** a job's status becomes header text through
  `runHeaderText` (`lib/byok/generation-run-state.ts`).
- **Local video tool:** a block that sends its `video` input to its own
  sidecar route uses `useVideoTool`; the sidecar uses `backend/video_tools.py`
  (`resolve_source`, `run_route`).
- **Run issues, settings, files:** `RunIssues` for "Fix before running",
  `SwitchRow` for an on/off setting (with children, a section shown while on),
  `DropTarget` for a drop zone; media inputs are read with the ref helpers in
  `lib/image-ref.ts`, `lib/video-ref.ts` and `audioUrls` (`lib/media-ref.ts`),
  never by keeping only strings. Cancels reject with `abortError`
  (`lib/abort.ts`).

`block-pieces-contract.test.ts` fails when block code copies a piece's
logic, or a block folder uses a raw pixel text size, a raw `<button>`, its own
AbortError or its own drop zone.

A block that must check something before the pipeline starts (such as a
pod) uses `useRunPreflight` (`lib/pipeline/run-preflight.ts`): all checks run
after Run is clicked and before any block starts, so a refusal costs
nothing. Keep the check registered while it runs, give its request a time
limit, return every problem as a message, and change no saved value in it.
What is known without asking anything stays a run blocker
(`run-blockers.ts`).

`suggestedUpstream` is what the add-block menu suggests first when a block
is inserted before this one; `SUGGESTED_NEXT_BY_TYPE`
(`lib/pipeline/block-suggestions.ts`) is what it suggests after one.

Block rules: "block" is the product term (not node, step or stage); one global
**Run Pipeline** button, no per-block run action; `execute` reads the `inputs`
it is given, not stale state; async work honours the `AbortSignal`; multiple
pipeline tabs run at once and cancellation is per tab. The runner marks a
block a cancel interrupts `cancelled`; a block that reports its own status
(`setExecutionStatus`, e.g. for a job resumed after a reload) ends a stopped
job as `cancelled` too, never leaving it `running`. Widths: `sm` 280,
`md` 360, `lg` 440, `huge` 540 px. A card is as tall as its content (the
reduced layout fixes it at 220, 320, 460 or 580 px); a media loader reporting
its items through `useMediaItemCount` takes the `md` width while no section
holds more than two. `role` (`image`, `video`, `loader`, `prompt`;
`lib/pipeline/block-role.ts`) sets the block's colour and its add-block menu
section; without it the role comes from the ports. Usage notes: a block that
needs explaining lists short lines in `info` on its `BlockDef`; the block card
shows the info button, and a block never builds its own. Spacing: the block body
makes the block's root a flex column with the standard gap (`gap-3`), so a
block sets no `space-y-*`, `gap-*` or `mt-*` between its top-level items.
Generation blocks (Text to Image,
the other four and Character Swap) have no sidecar; they use `/api/generation/*` and
`/api/jobs*`, take references only from loader blocks (`starterPrereqs`), and
read every selector and limit from the ledger. A block's entry in
`GENERATION_BLOCK_CONFIGS` (`lib/byok/generation-blocks.ts`) may narrow that:
a subset of the ledger's model ids (`models`), a `defaultPrompt` whose
`{video1}`-style names follow the ledger's mentions (the user can edit it;
while the stored text is that template in any of the ledger's syntaxes,
`isDefaultPrompt`, it follows the selected model, and an edit is kept),
`upstreamPrompt: false` for a block that never takes its prompt from upstream,
`promptRequired: true` for a block that needs a prompt even where the ledger
marks it optional (an empty prompt is a blocking issue and the run stops before
anything is sent),
exact reference counts and a loader per kind (Character Swap); whether a model
runs on a provider still comes from the catalog. Every generation prompt field
is a `MentionTextarea` (`components/byok/mention-textarea.tsx`): the mentions
of the attached references (`mentionSegments` in `lib/byok/mentions.ts`) are
coloured with `kindAccent(kind).mention` by a layer over the textarea.

**Remote ComfyUI** (`backend/remote_comfyui/`) has its own rules. A workflow
is usable when the pod has its label, a JSON file in ComfyUI's
`user/default/blockflow` (schema 1, parsed strictly by `manifest.py`). The
template keeps its labels in a root `.blockflow/` folder, outside
`workflows/`, and copies them there at every start. Workflows saved in
ComfyUI are never read. A label holds the API graph that runs, the inputs (each with a
`min`, a `max` and an optional prompt `mention`; kinds it doesn't list are
ignored; only an input with `"as": "references"`, the list of a
`MiniMaxH3ReferencePack` node, can have a `max` above 1, and `min_files` is
how many files it needs in total), the settings (a select can send numbers
with `values`, as Resolution does for megapixels)
with their hard limits, the output, the stage names, the models it needs
and, optionally, the one Power Lora Loader (rgthree) node users control.
That node matches names loosely, so only exact names from the pod's live
list may reach it, and nothing the author left in its slots runs.
A new labelled workflow needs no Studio change unless it needs a new kind of
input, setting or output; a workflow takes at most one input of each media
kind. Choosing a workflow in the block turns an Omni Reference Loader that
only it uses off when the workflow takes no list of files, and the one
directly before it back on when it does (`lib/remote-comfyui/omni-loader.ts`).
`validation.py` is the authority on limits and rejects a value, never
clamps it; the block repeats its checks. Everything the pod sends is
untrusted. The pod's address is a private pref
(`settings_store.PRIVATE_APP_PREFS`): never put it in a reply, job record,
flow, log or error. Follow no redirects and use no environment proxy. A job is
sent to ComfyUI at most once: its id is stored first, and a lost reply is
settled by looking that id up. Polling decides how a job ends; the WebSocket
only updates what is shown, and progress is of the current step, never of the
whole job. Anything that uses the pod (a run, an upload or a cancel) needs the
user's yes first, like a paid generation.

**Adding a model or provider:** add a `ModelEntry` to `backend/byok/catalog.py`
(types in `spec.py`), map the request in the provider adapter, test the exact
request body with a mocked transport, then regenerate the frontend fixtures
(`uv run python tests/test_byok_catalog_fixture.py`) and run the frontend tests.
Record anything the provider leaves unclear in `UNVERIFIED`, and features the
app deliberately does not offer in `UNSUPPORTED_FEATURES`.

- Kie (`backend/byok/providers/kie.py`): the `FAMILIES` table maps a model
  prefix to its reference and resolution fields; special fields go in
  `_build_input`. PiAPI (`backend/byok/providers/piapi.py`): `BUILDERS` maps
  the model string to a builder returning `(task_type, input, config)`. A model
  with no mapping fails with `unsupported` rather than sending a guess.
- Update the expected-model lists in `tests/test_byok_ledger.py`, limits in
  `tests/test_byok_validation.py` and exact bodies in
  `tests/test_byok_requests.py`.
- A new provider also needs: `PROVIDERS`/`PROVIDER_NAMES` in `spec.py`, a
  `ProviderAdapter` subclass registered in `ADAPTERS`
  (`backend/byok/providers/`) whose raw task statuses map to
  `ProviderTaskStatus` (`backend/statuses.py`) in one `task_status` function,
  errors mapped to the kinds in `backend/byok/errors.py` (whether a kind is
  retried is declared once, in `RETRY_POLICY` there), its credential name in `ALLOWED_CREDENTIALS`
  (`backend/settings_store.py`) and `CREDENTIALS` (`backend/byok/service.py`),
  and the frontend key specs (`lib/settings/client.ts`,
  `components/settings/provider-keys.tsx`, `lib/provider-referrals.ts`).

**Prices** come from the price ledger, maintained in
[Hearmeman24/blockflow-prices](https://github.com/Hearmeman24/blockflow-prices)
(bundled copy in `prices/`, code in `backend/byok/pricing.py`). A new model
gets an estimate only after that repository maps its price rows (or records a
`not_priceable` note); then run `uv run python scripts/sync_price_ledger.py`
here (`--check` exits 1 when the bundled copy is behind). A new billing scheme
needs `pricing.py` changes and tests in `tests/test_byok_pricing.py`. The
provider's charge after a run (`job.cost`) is authoritative; estimates are
estimates.

## Code patterns

A backend route that never echoes the body and maps error kinds to statuses
(`custom_blocks/prompt_writer/backend.block.py`):

```python
_STATUS_BY_KIND = {"validation": 422, "unavailable": 503, "timeout": 504}

@router.post("/generate")
async def generate(request: Request) -> JSONResponse:
    try:
        payload = json.loads(await request.body())
    except (ValueError, UnicodeDecodeError):
        # Never echo the body: it could hold anything the client sent.
        return JSONResponse({"ok": False, "kind": "validation", "message": "Send the request as JSON."},
                            status_code=422)
    result = await run_in_threadpool(service.generate, payload, service.default_deps())
    status = 200 if result["ok"] else _STATUS_BY_KIND.get(result["kind"], 502)
    return JSONResponse(result, status_code=status)
```

A ledger-driven control: options and availability come from the catalog, not
from constants (`frontend/src/components/byok/model-select.tsx`):

```tsx
const options = useMemo(
  () => modelsForBlock(catalog, { mode, models }).map((model) => ({
    model,
    availability: modelAvailability(catalog, model.id, provider, mode),
  })),
  [catalog, mode, provider, models],
)
```

A test that mocks the provider at the HTTP transport and asserts the request
(`tests/test_byok_balances.py`):

```python
def test_kie_balance_reads_credits_and_converts_to_usd():
    adapter, transport = _adapter("kie", {"code": 200, "msg": "success", "data": 100.5})
    bal = adapter.get_balance(KIE_KEY)
    assert bal.amount == 100.5 and bal.unit == "credits"
    assert transport.calls[0]["url"] == "https://api.kie.ai/api/v1/chat/credit"
```

Non-blocking warnings go to the block header; errors that block a run stay in
the body (`frontend/src/components/byok/generation-block-shell.tsx`):

```tsx
if (state.missingOutput) {
  warnings.push({
    id: 'missing-output',
    message: `No output block. Add ${article(state.viewer.label)} ${state.viewer.label} after this block to see the result.`,
    action: { label: `Add ${state.viewer.label}`, onClick: state.addViewer },
  })
}
useHeaderWarnings(setHeaderWarnings, warnings)
```

## State machines

Each lifecycle is declared once, as a typed state and one pure transition
function or table. Readers handle every state, so adding one fails the build or
a test instead of falling through. A stored or public status string never
changes without asking.

| Machine | Where | States |
|---|---|---|
| Status vocabularies shared with the frontend, and the job lifecycle (`JOB_TRANSITIONS`, `can_transition`, enforced by the job store); the generated contract is `frontend/src/lib/status/__fixtures__/status-contract.json` | `backend/statuses.py` | `JobStatus` (`QUEUED`, `RUNNING`, `COMPLETED`, `FAILED`, `CANCELLED`, `TIMED_OUT`), `ErrorKind`, `RunStatus`, `BlockResultStatus`, `UpdateState`, `StepStatus`, `StorageMode`, `BalanceStatus`, `PriceRefreshStatus`, `ReferenceCheckStatus`, `RemoteConnectionStatus`, `RemoteReadinessStatus`, `JobPhase` |
| Same vocabularies, frontend side | `frontend/src/lib/status/index.ts` | one `as const` list per backend enum, plus the generation run statuses |
| Job store (applies `can_transition`) | `backend/job_store.py` | terminal job statuses are final |
| Job phase of an active job (memory only) | `backend/byok/service.py` | `preparing`, `submitting`, `polling`, `downloading` |
| Retry policy per error kind (`RETRY_POLICY`) | `backend/byok/errors.py` | one entry per `ErrorKind` |
| Provider task status (`task_status`) | `backend/byok/providers/kie.py` | `ProviderTaskStatus`: `QUEUED`, `RUNNING`, `COMPLETED`, `FAILED` |
| Provider task status (`task_status`) | `backend/byok/providers/piapi.py` | same four |
| Run recording for jobs no frontend watches (`RUN_FOR_JOB_STATUS`, `RUN_SOURCES`) | `backend/mcp_runs.py` | the saved run for each job status, or none; MCP jobs (`run-mcp-`) and character sheets (`run-sheet-`) get one, other sources none |
| What a job counts towards the MCP budget (`ESTIMATE_COUNTS`) | `backend/mcp_budget.py` | for each job status, when a job without a known charge counts its estimate |
| MCP `generate` and `generate_batch` stages (`GenerateStage`) | `blockflow_mcp/tools_generation.py` | `validate`, `estimate`, `submit`, `wait` |
| Remote ComfyUI connection (`next_connection`), workflow readiness (`next_readiness`) and the worker of one job (`next_run`, memory only) | `backend/remote_comfyui/states.py` | connection: `not_configured`, `configured`, `invalid` (the stored address fails the URL check; never used); readiness: `checking`, `ready`, `missing`, `cannot_connect`, `unavailable`; run: `preparing`, `submitting` (entered at most once), `confirming` (the reply was lost), `following`, `downloading`, `expiring`, `cancelling`, then `completed`, `failed`, `timed_out` or `cancelled` |
| Update engine (`UPDATE_TRANSITIONS`, `STEP_TRANSITIONS`) | `backend/app_update/engine.py` | update states and step statuses |
| Launcher outcome (`LaunchOutcome`, `EXIT_CODES`) and web interface mode (`FrontendMode`) | `app.py` | `stopped`, `server_exited`, `setup_failed`, `setup_interrupted`, `bad_port`, `port_in_use`, `build_missing`, `build_failed`; `FrontendMode`: `build` (default), `dev` (`--dev`), `prebuilt` (`--packaged`); `StopSignals` (`STOP_SIGNALS`: SIGINT, SIGTERM, SIGHUP): running, then stopping after the first signal, when later ones are ignored |
| Launcher control files, request order, launch mode | `backend/app_update/launcher_protocol.py` | `ControlFile`, `REQUEST_ORDER`, `LaunchMode` (`dev`, `packaged`, `unknown`; `packaged` is the built web interface, from `uv run app.py` or `--packaged`; reported as `launch_mode` by `/api/app/version`) |
| Production build of the web interface | `backend/app_update/frontend_build.py` | `BuildState`: `missing`, `stale`, `current` (the stamp next to the standalone server against a hash of the build inputs and the backend port) |
| Install plan | `scripts/install_steps.py` | `StepReason` (incl. `build_missing`, `build_stale`), `FastMCP` outcomes |
| Doctor checks | `scripts/doctor.py` | `STATUSES` (`ok`, `warn`, `fail`, `skip`), `CHECK_IDS` |
| How the Remote ComfyUI block is tied to the run it shows (`nextLink`) | `frontend/src/lib/remote-comfyui/run.ts` | `none`, `runner`, `recovering` (a reload came before the submit was answered; its job is looked up, never sent again), `reattached`; the last two block a new run |
| Pipeline run per tab (`transitionRun`) | `frontend/src/lib/pipeline/run-phase.ts` | `idle`, `checking` (only when a block that will run has a preflight, `run-preflight.ts`; nothing has started, and a refusal or Stop returns to `idle` with the previous outcome), `running`, `cancelling`, `resuming` |
| Loop mode (`transitionLoop`) | `frontend/src/lib/pipeline/loop-mode.ts` | `off`, `looping` (awaiting a run or a restart) |
| Run outcome (`deriveRunStatus`) | `frontend/src/lib/pipeline/run-outcome.ts` | `completed`, `partial`, `failed` |
| Block state | `frontend/src/lib/pipeline/block-state.ts` | `BlockStatus`: `idle`, `running`, `completed`, `error`, `skipped`, `cancelled` |
| Job poll registry | `frontend/src/lib/pipeline/job-poller.ts` | active polls per block |
| Generation block run | `frontend/src/lib/byok/generation-run-state.ts` | `idle`, active statuses, `completed`, `failed`, `timed_out`, `cancelled` |
| Generation block readiness | `frontend/src/lib/byok/generation-readiness.ts` | `loading`, `catalog_error`, `no_keys`, `no_model`, `unavailable`, `blocked`, `ready` |
| Upstream prompt switch | `frontend/src/lib/byok/upstream-prompt-choice.ts` | on or off, changed on source edges only |
| Cost estimate | `frontend/src/lib/byok/use-cost-estimate.ts` | `disabled`, `loading`, `ready`, `unavailable`, `error` |
| Provider catalog load | `frontend/src/lib/byok/use-provider-catalog.ts` | `loading`, `error`, `ready` |
| Loader item display | `frontend/src/lib/byok/loader-item-display.ts` | `saving`, `not_saved`, `broken`, `flagged`, `unverified`, `ok` |
| Transfer restore | `frontend/src/lib/byok/transfer-status.ts` | `ready`, `error`, `interrupted` |
| Reference health check | `frontend/src/lib/byok/use-reference-health.ts` | `idle`, `checking`, `checked`, `failed` |
| Viewer history | `frontend/src/lib/use-viewer-history.ts` | `viewerHistoryReducer` (`output`, `clear`, `select`, `show_older`; at most `MAX_VIEWER_HISTORY` kept, the strip shows the latest `revealed`) |
| Async read (`useResource`) | `frontend/src/lib/resource.ts` | `loading`, `error`, `ready` |
| Async write (`useMutation`) | `frontend/src/lib/mutation.ts` | `idle`, `pending`, `error` |
| Updater dialog | `frontend/src/components/app-update/update-view.ts` | `closed`, `confirm`, `progress` |
| Character wizard | `frontend/src/components/characters/wizard-phase.ts` | `editing`, `creating`, `uploading`, `partial`, `retrying`, `done` |
| Character sheet run (`nextSheetRun`) | `frontend/src/lib/characters/sheet-state.ts`; one record per character lives in `frontend/src/lib/characters/sheet-runs.ts`, outside any component, so switching characters or leaving the page drops neither the job nor its store-once | `idle`, `running`, `saving`, `failed`; a failure says whether Retry sends again or re-stores the finished image |
| Character mutation queue | `frontend/src/lib/characters/mutation-queue.ts` | serial queue |

Adding or changing a lifecycle:

- Declare the states once: a `StrEnum` in `backend/statuses.py` when the value
  crosses the API, otherwise a TypeScript union next to the feature (or in
  `frontend/src/lib/status` when several features share it).
- Write one pure transition function or table, and unit-test every state and
  event pair.
- Read the state with an exhaustive `switch` or `Record`, so a new state fails
  the build.
- A vocabulary that crosses a boundary goes into `statuses.contract()`; then run
  `uv run python tests/test_status_contract_fixture.py` and commit the fixture.
- Components load and write asynchronously with `useResource` and
  `useMutation`, not ad hoc loading flags.
- Changing a stored or public status string is an "Ask first" item.

## Engineering rules

### Test-driven development

No production code without a failing test first: write the test, run it and see
it fail for the expected reason, write the minimal implementation, see it pass,
then refactor. Tests assert the behaviour produced, not only that a route
returns 200 or a component renders: the file written, the state stored, the
payload sent, the fields returned. Before a non-trivial change, list the edge
cases: empty, missing or malformed input; network and provider failures;
partial failures; concurrency; boundary values and large inputs; Unicode; auth
failures; cancellation through `AbortSignal`. Tests never call a real provider.
Tests that need paid APIs, real credentials or human visual judgment are flagged
to the user before they are written. Mock at the boundary (the HTTP transport,
the command runner), never the logic under test.

### Blast radius before fixing

Classify a block bug first: a **local defect** (this block only), a **contract
defect** (shared pipeline semantics, media references, settings, credentials,
cancellation, artifacts, provider input shape, generated block glue) or a
**sibling-pattern defect** (a pattern other blocks copied). For the last two,
audit the siblings and shared helpers before fixing, and fix in the shared
place when that is where the bug is. For every non-trivial fix, record the
failing surface, the shared contract involved, what you audited, why the fix is
local or shared, and regression tests for the whole class. A surgical local fix
is allowed only when labelled as one, with follow-up work tracked.

### Product conventions

- Keys live only in the backend settings store (allow-listed names in
  `backend/settings_store.py`, file mode 0600). The API returns only
  "configured" and the last four characters; job records strip secret-named
  fields and errors redact the key.
- A character sheet is one of the character's own images marked as its sheet
  (`characters.sheet_id`): no fourth media kind, and the References tab gives it
  its own section, and the Images grid badges it. Its default prompt lives in `backend/character_sheet.py`
  (served by `GET /api/characters/sheet/prompt`); a user's edit is the
  `character_sheet_prompt` preference. A sheet generation is a job with source
  `character_sheet`, sent with a `label` and `character_id`; it records an
  Artifacts run like an MCP job (`run-sheet-…`, Source **Character sheet** in
  `lib/artifacts/filters.ts`), so a sheet whose tab died before it was stored is
  still listed and downloadable.
- The Prompt Writer sends a fixed harness in front of the user's Instructions
  (`frontend/src/lib/prompt-writer/harness.ts`). It is part of the app: not shown
  in the block, not saved with a flow and not editable.
- A pipeline run is saved as one artifact per block that generated something
  (`lib/pipeline/run-artifacts.ts`), each with the whole flow and only its own
  media; several outputs of one block stay together.
- Saved flows carry `schema_version`; removed or unknown block types load as
  unsupported blocks and are never dropped silently.
- Filters and sort state belong in URL search params.
- Use the existing structured parsers and shared helpers; prefer existing block
  and pipeline patterns over new abstractions.
- A route that takes a file as its raw body streams it to disk with
  `backend/upload_stream.py` (`receive_upload`), never `await request.body()`,
  and runs blocking work (hashing, folder scans, image processing, uploads)
  with `run_in_threadpool`. The browser sends the `File` itself
  (`lib/post-file.ts`), not `file.arrayBuffer()`. A loader's `save-local` and
  file-host `upload` routes use `backend/block_uploads.py`.
- A route that runs a long child process (ffmpeg, RIFE) or downloads a source
  uses `backend/cancellable.py`: `run_while_connected` stops the work when the
  client goes away, `run_child` terminates (then kills) the child on cancel or
  timeout, `download_to` streams to disk. Remove partial outputs when it raises.

### UI design system

- **Dark theme only** (`class="dark"` on `<html>`).
- **Primitive-first:** use `components/ui/*` (`Button`, `Input`, `Select`,
  `Textarea`, `Dialog`/`AlertDialog`, `Progress`) instead of raw elements or
  hand-made overlays. No `confirm()`/`alert()`/`prompt()`.
- **Tokens:** dense text uses `text-2xs` / `text-3xs` / `text-4xs`; state colours
  use `--success` / `--warning` / `--info` / `--link` and `destructive`, not raw
  `emerald-*`, `amber-*` or `blue-*`. Block-role colours from
  `blockRoleStyle()` (`frontend/src/lib/pipeline/block-role.ts`: image violet,
  video blue, loader amber, prompt emerald) and the media-kind accents from
  `kindAccent()` (`frontend/src/lib/byok/kind-accent.ts`) are decorative and
  never signal state.
- **Block spacing:** one vertical gap between a block's top-level items, set by
  the block body in `block-card.tsx`; blocks do not set their own on the root
  (a contract test in `block-contracts.test.tsx` enforces it). Tighter gaps
  stay inside a group, such as a field's label and control.
- **Shared atoms:** the block pieces (`PromptField`, `RunIssues`, `SwitchRow`,
  `DropTarget`, see "Shared pieces"
  above), `StatusBadge`, `WarningBadge` with `useHeaderWarnings`,
  `AlertPanel`, `EmptyState`, `PageHeader`, `FavoriteButton`,
  `DeleteIconButton`, `BlockField`, `BlockFooter` (a top-level item of the
  block, which the body makes a flex column; its `actions` slot sits above the
  divider), `pipeline/download-button` (the viewers' Download link;
  `iconOnly` for a bottom row, with the path as its tooltip),
  `pipeline/viewer-strip` (`ShowOlderButton`, `LazyVideoThumb` and
  `MediaStrip` for the viewer strips, which render the latest
  `VIEWER_STRIP_PAGE` entries of `useViewerHistory`),
  `pipeline/media-viewer` (`MediaViewer`, the Image and Video Viewer body: the
  media at its own aspect ratio, the counter and "Open full screen" on it, and
  one bottom row of thumbnails, cost, Clear and Download) with
  `pipeline/media-lightbox` (`MediaLightbox`, its full-screen Dialog, which
  shares the viewer's selection), `BlockRoleTile`,
  the Settings pieces in `settings/settings-ui` (`SettingsSection`,
  `SettingsGroup`, `SettingsPanel`, `SettingsRow`, `SettingsSwitchRow`,
  `SettingsHelp` and `SettingsLoadError`, built from `ui/field` and `ui/item`;
  every Settings section uses them and adds no headings, borders or spacing of
  its own),
  `external-link` (`ExternalLink`, a text link that opens in a new tab),
  `pipeline/collapsible-section`, `pipeline/block-info-button` (rendered by the
  block card from `BlockDef.info`), `ChipTooltip`,
  `byok/media-thumb`, `byok/reference-badges` (input badges that add their
  mention to a prompt), the setting chips in `byok/generation-settings`
  (`ChoiceChip`, `SecondsStepper`, `NumberChip`), and the `lib/` helpers. Add to a shared module before
  pasting a second copy. Async state uses `useResource` / `fromSWR`
  (`lib/resource.ts`) for reads and `useMutation` (`lib/mutation.ts`) for
  writes, not hand-rolled `loading` / `error` / `saving` flags.
- **Three states:** every data-driven surface has a `Skeleton` loading state,
  an `EmptyState` with one action, and a readable error with one recovery
  action; transient feedback uses `sonner` toasts.
- **One primary action per view**; on `/generate` it is **Run Pipeline**.
- **Layout:** content pages use one of the two standard max-widths and
  `PageHeader`.

### Delivery

- Work on a branch for non-trivial changes and keep each change scoped to its
  task.
- Before handing off: `git status --short`, confirm no unrelated user changes
  were touched, run the relevant gates, and report what changed, what was
  verified and what is not pushed.
- Do not push, merge to `main`, release or open a pull request without the
  user's explicit confirmation in the conversation. Committed locally is not
  done.
- Releases and in-app updates: the release repository is `DEFAULT_REPO` in
  `backend/app_update/settings.py`. Before tagging, sync the price ledger and
  run every gate including the build. Bump `version` in `package.json` (and
  `pyproject.toml`), tag `vX.Y.Z` (pre-releases `vX.Y.Z-beta.N`) on `main`'s
  history, push the tag and publish a GitHub Release. Never rewrite `main` or
  move a published tag: users update with `git merge --ff-only <tag>`, then
  `uv sync --frozen`, `npm --prefix frontend ci` (only when the lockfile
  changed), the block codegen, the production build (while the web interface
  is paused; a failed build rolls the update back and rebuilds the previous
  version) and a restart through `app.py`'s supervisor. A change to `app.py`
  itself needs a manual restart, and the build then happens on that start. By
  hand: stop the app, `git fetch --tags origin`, `git merge --ff-only vX.Y.Z`,
  `uv sync --frozen`, then `uv run app.py` (it reinstalls the frontend when
  the lockfile changed and rebuilds the web interface).

## Beta status

- **Report a bug:** open an issue with the bug template
  (`.github/ISSUE_TEMPLATE/bug_report.yml`) and attach `python3
  scripts/doctor.py --json` (it contains no keys). Never paste an API key.
- **Not yet verified:** most provider paths have only run against mocks. The
  ledger's `UNVERIFIED` list (`backend/byok/catalog.py`) records where the
  provider documentation was silent or contradictory.
