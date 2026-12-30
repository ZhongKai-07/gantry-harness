"""MCP server connections: config validation, tool loading, connectivity test."""

import asyncio
import json
import logging
import re
import time
from typing import Any

from app.models import McpServer
from app.schemas import McpTestResult, McpToolInfo, McpToolsResult

log = logging.getLogger(__name__)

CONNECT_TIMEOUT = 15
# A successful tool list is reused for this long across agent rebuilds (every
# new conversation, restart or capability change rebuilds). The adapter's tool
# objects are stateless -- it opens a fresh session per call -- so sharing them
# across agents is safe. Failures are never cached: a down server is retried
# on the next build, as before. The cache always holds the server's raw names;
# model-facing renames are applied per load on copies (see _dedupe_tool_names).
TOOL_CACHE_TTL = 600.0
_tool_cache: dict[str, tuple[float, list]] = {}

# OpenAI-compatible APIs validate ``tools[].function.name`` against
# ``^[a-zA-Z0-9_-]+$`` (max 64 chars) and reject the whole request with a 422
# otherwise. The MCP spec lets servers name tools freely -- e.g.
# ``train.query_train_tickets`` -- so names are rewritten before they reach the
# model. Only the label changes: the adapter's call closure captured the
# original MCP name at conversion time, so the server still gets the raw name.
_INVALID_NAME_CHARS = re.compile(r"[^a-zA-Z0-9_-]")
MAX_TOOL_NAME_LENGTH = 64


def validate_config(transport: str, config: dict[str, Any]) -> None:
    # stdio 会在宿主进程内 spawn 子进程，绕过沙箱隔离，已整体禁用。
    if transport == "stdio":
        raise ValueError("stdio 协议已禁用，仅支持 sse / streamable_http")
    if transport not in ("sse", "streamable_http"):
        raise ValueError(f"未知协议：{transport}")
    url = config.get("url", "")
    if not url.startswith(("http://", "https://")):
        raise ValueError("必须填写 http(s) 地址")


def build_connection(name: str, transport: str, config: dict[str, Any]) -> dict:
    conn: dict[str, Any] = {"transport": transport, "url": config["url"]}
    if config.get("headers"):
        conn["headers"] = config["headers"]
    return conn


async def _tools_from_connection(name: str, transport: str, config: dict) -> list:
    from langchain_mcp_adapters.client import MultiServerMCPClient

    client = MultiServerMCPClient({name: build_connection(name, transport, config)})
    return await asyncio.wait_for(client.get_tools(), timeout=CONNECT_TIMEOUT)


def server_fingerprint(server: McpServer) -> str:
    """Canonical JSON of everything that changes a server's tools or prompt
    section; keys the tool cache and rolls up into the agent cache key."""
    return json.dumps(
        [
            server.id,
            server.name,
            server.transport,
            server.config_json,
            server.updated_at.isoformat() if server.updated_at else None,
        ],
        sort_keys=True,
        separators=(",", ":"),
    )


def servers_fingerprint(servers: list[McpServer]) -> str:
    return json.dumps(sorted(server_fingerprint(s) for s in servers))


def sanitize_tool_name(name: str) -> str:
    """Map an MCP tool name onto the OpenAI function-name charset."""
    return _INVALID_NAME_CHARS.sub("_", name)[:MAX_TOOL_NAME_LENGTH] or "tool"


def _dedupe_tool_names(groups: dict[str, list]) -> dict[str, list]:
    """Sanitize every tool's name, resolving collisions with _2/_3 suffixes.

    Flattened MCP names share one namespace with the platform tools, so both
    raw duplicates (two servers exposing ``search``) and names that collide
    only after sanitizing (``a.b`` vs ``a_b``) are suffixed deterministically
    in server order. Renamed tools are shallow copies, never in-place edits,
    so cached objects keep their raw names and the result is stable across
    rebuilds regardless of cache state.
    """
    used: set[str] = set()
    out: dict[str, list] = {}
    for server, tools in groups.items():
        renamed = []
        for tool in tools:
            base = sanitize_tool_name(tool.name)
            name, n = base, 2
            while name in used:
                suffix = f"_{n}"
                name = base[: MAX_TOOL_NAME_LENGTH - len(suffix)] + suffix
                n += 1
            if name != tool.name:
                log.info(
                    "MCP server '%s': tool %r exposed to the model as %r",
                    server,
                    tool.name,
                    name,
                )
                tool = tool.model_copy(update={"name": name})
            used.add(name)
            renamed.append(tool)
        out[server] = renamed
    return out


async def load_enabled_tool_groups(servers: list[McpServer]) -> dict[str, list]:
    """Load tools from enabled servers concurrently, grouped by server name;
    a broken server never blocks chat, and slow servers don't stack their
    connect timeouts. Empty groups (unavailable servers) are omitted.

    Successful tool lists are cached per server config, so a rebuild reconnects
    only to servers whose config changed or whose cache entry expired. Tool
    names come back sanitized to the OpenAI charset, deduplicated across all
    groups, so whatever reads ``tool.name`` downstream (the bound tool list,
    the prompt section) is consistent by construction."""

    async def _load(server: McpServer) -> list:
        # stdio 协议已禁用；库中若有使用它的记录则跳过加载。
        if server.transport == "stdio":
            log.warning("MCP server '%s' uses disabled stdio transport, skipped", server.name)
            return []
        fingerprint = server_fingerprint(server)
        cached = _tool_cache.get(fingerprint)
        if cached is not None and time.monotonic() - cached[0] < TOOL_CACHE_TTL:
            return cached[1]
        try:
            tools = await _tools_from_connection(
                server.name, server.transport, server.config_json
            )
        except Exception as exc:  # noqa: BLE001 - degrade gracefully per server
            log.warning("MCP server '%s' unavailable: %s", server.name, exc)
            return []
        _tool_cache[fingerprint] = (time.monotonic(), tools)
        return tools

    groups = await asyncio.gather(*(_load(s) for s in servers))
    return _dedupe_tool_names({s.name: g for s, g in zip(servers, groups) if g})


def _tool_info(tool: Any) -> McpToolInfo:
    """Extract name/description/JSON-schema from a langchain tool, defensively."""
    schema: dict[str, Any] = {}
    try:
        raw = getattr(tool, "args_schema", None)
        if isinstance(raw, dict):
            schema = raw
        elif raw is not None and hasattr(raw, "model_json_schema"):
            schema = raw.model_json_schema()
    except Exception:  # noqa: BLE001 - schema is best-effort metadata
        schema = {}
    if not schema:
        schema = {"type": "object", "properties": getattr(tool, "args", {}) or {}}
    return McpToolInfo(
        name=tool.name,
        description=getattr(tool, "description", "") or "",
        input_schema=schema,
    )


async def fetch_tools(transport: str, config: dict) -> McpToolsResult:
    """Probe a server and return full tool metadata; doubles as a status check."""
    try:
        validate_config(transport, config)
    except ValueError as exc:
        return McpToolsResult(ok=False, detail=str(exc))
    try:
        tools = await _tools_from_connection("probe", transport, config)
        return McpToolsResult(
            ok=True,
            detail=f"发现 {len(tools)} 个工具",
            tools=[_tool_info(t) for t in tools],
        )
    except Exception as exc:  # noqa: BLE001 - surface any connection error
        return McpToolsResult(ok=False, detail=str(exc)[:400])


async def test_connection(transport: str, config: dict) -> McpTestResult:
    result = await fetch_tools(transport, config)
    return McpTestResult(
        ok=result.ok, tools=[t.name for t in result.tools], detail=result.detail
    )