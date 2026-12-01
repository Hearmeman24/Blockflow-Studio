"""Readable results for tool calls with wrong arguments.

FastMCP refuses an unknown, missing or badly typed argument before the tool
runs, with pydantic's own text. ``argument_error`` turns that into the usual
result. Nothing here needs FastMCP."""

from collections.abc import Mapping, Sequence
from typing import Any

from blockflow_mcp.client import error
from blockflow_mcp.tools_generation import ITEM_FIELDS

_UNKNOWN = {"unexpected_keyword_argument", "extra_forbidden"}
_MISSING = {"missing_argument", "missing", "missing_keyword_only_argument"}


def _name(loc: Sequence[Any]) -> str:
    """``("references", 0, "path")`` as ``references[0].path``."""
    text = ""
    for part in loc:
        text += f"[{part}]" if isinstance(part, int) else f".{part}" if text else str(part)
    return text or "arguments"


def argument_error(tool: str, schema: Mapping[str, Any], problems: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """``schema`` is the tool's input schema, and ``problems`` pydantic's
    ``errors()``. The values that were sent are never repeated."""
    arguments = list(schema.get("properties") or {})
    issues: list[dict[str, str]] = []
    parts: list[str] = []
    for found in problems:
        name = _name(found.get("loc") or ())
        if found.get("type") in _UNKNOWN:
            problem, text = "unknown", f"'{name}' is not an argument of this tool."
            if tool == "generate_batch" and name in ITEM_FIELDS:
                text += f" Put '{name}' in each of the items."
            else:
                text += " Remove it."
        elif found.get("type") in _MISSING:
            problem, text = "missing", f"'{name}' is required."
        else:
            problem, text = "invalid", f"'{name}': {str(found.get('msg') or 'invalid value').rstrip('.')}."
        issues.append({"argument": name, "problem": problem, "message": text})
        parts.append(text)
    takes = f"It takes: {', '.join(arguments)}." if arguments else "It takes no arguments."
    return error("invalid_arguments", f"{tool} was not run. {' '.join(parts)} {takes}", issues=issues,
                 arguments=arguments, required=list(schema.get("required") or []))
