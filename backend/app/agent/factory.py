"""Build and cache deep agents per (user, conversation, model config).

User isolation is injected here:
- thread_id (set by the chat service) = "{user_id}:{conversation_id}"
- /memories/ routes to a per-user namespace in the SQLite store
- /workspace/ and /uploads/ route to per-user directories on disk; the
  conversation's workdir (a sub-path of that workspace) is only where
  ``execute`` starts, the /workspace/ root itself never moves
Global capabilities (admin-managed):
- /skills/ routes to the enabled-skills view; skills=["/skills/"] loads them
- enabled MCP servers contribute tools via langchain-mcp-adapters

The cache key fingerprints every build input (model config, skills flag, MCP
configs, security settings, permission mode, sandbox, workdir), so a change
takes effect on the next run with no explicit invalidation and only invalidates
what it actually touches. The one exception is the user's knowledge base
list, read from disk per build: the knowledge API bumps a per-user version.
"""

import asyncio
import json
import platform
from collections import OrderedDict
from fnmatch import fnmatchcase
from typing import Any

from deepagents import FilesystemPermission, create_deep_agent
from deepagents.backends import (
    CompositeBackend,
    FilesystemBackend,
    LocalShellBackend,
    StoreBackend,
)
from deepagents.middleware.summarization import create_summarization_tool_middleware
from langchain.agents.middleware import InterruptOnConfig, TodoListMiddleware

from app.agent.chat_model import ChatOpenAICompat
from app.agent.prompts import (
    SHELL_LOCAL,
    SHELL_SANDBOX,
    SHELL_STATELESS,
    SYSTEM_PROMPT_RULES,
)
from app.agent.sandbox import DockerSandbox, ensure_sandbox_ready
from app.agent.tools import ask_user, make_knowledge_tool, make_schedule_tool
from app.core.config import settings
from app.core.crypto import decrypt_secret
from app.models import McpServer, ModelConfig, PermissionMode
from app.services.knowledge import list_base_metas
from app.services.mcp import load_enabled_tool_groups, servers_fingerprint
from app.services.model_providers import merge_model_kwargs, thinking_kwargs
from app.services.skills import enabled_view_dir


def _mcp_prompt_section(groups: dict[str, list]) -> str:
    """Tell the model which tools come from which MCP server.

    langchain-mcp-adapters injects MCP tools under their bare names (no
    mcp__ prefix), so without this section the model tends to misidentify
    them as platform built-ins when asked about tool provenance. The names
    listed here are read off the tool objects themselves, which
    ``load_enabled_tool_groups`` has already renamed to the OpenAI charset
    (dots etc. become underscores), so the prompt can never drift from the
    bound tool list.
    """
    if not groups:
        return ""
    lines = [
        "\n\n已挂载的外部 MCP 服务及其工具（MCP 工具以扁平命名直接注入工具列表，"
        "没有 mcp__ 前缀，不要误判为平台内置工具）："
    ]
    for name, tools in groups.items():
        lines.append(f"- {name} 服务：{'、'.join(t.name for t in tools)}")
    return "\n".join(lines)


def _knowledge_prompt_section(metas: list[dict]) -> str:
    """Describe the knowledge feature so the model never guesses its state.

    Base names are baked in at build time; the knowledge API bumps the user's
    cache version on create/rename/delete so cached agents stay accurate.
    With no bases the tool still exists and answers authoritatively —
    without this section the model tends to "investigate" stale source
    copies in the workspace and hallucinate the feature's absence.
    """
    if not metas:
        return (
            "\n\n平台提供私有知识库功能（search_knowledge 工具），当前用户尚未创建知识库。"
            "被问及知识库内容或状态时调用该工具获取权威结果，"
            "不要通过阅读工作区里的源码副本推断平台功能。"
        )
    lines = [
        "\n\n当前用户的私有知识库（问题可能涉及其内容时，先调用 search_knowledge 检索，"
        "回答时注明检索到的来源文档名；检索无结果则如实告知）："
    ]
    for meta in metas:
        lines.append(f"- {meta['name']}：{meta.get('description') or '无描述'}")
    return "\n".join(lines)


def _shell_prompt(sandboxed: bool, workdir: str) -> str:
    """Shell paragraph of the system prompt, plus the bound start directory."""
    base = SHELL_SANDBOX if sandboxed else SHELL_LOCAL
    if not workdir:
        return f"{base}\n{SHELL_STATELESS}"
    # Local mode has no /workspace/ in the shell: name the bound directory as
    # a workspace-relative path, or the model cds into a non-existent path.
    bound = f"/workspace/{workdir}" if sandboxed else f"工作区下的 {workdir} 子目录"
    return (
        f"{base}\n{SHELL_STATELESS}\n"
        f"- 本会话绑定的初始工作目录是 {bound}，任务相关文件请放在该目录下；"
        "文件工具的 /workspace/ 虚拟根仍是整个工作区，其他目录照常可访问。"
    )


def _system_prompt(
    sandboxed: bool, workdir: str, mcp_section: str = "", knowledge_section: str = ""
) -> str:
    return (
        f"{SYSTEM_PROMPT_RULES}\n{_shell_prompt(sandboxed, workdir)}\n\n当前运行环境：{_OS_INFO}"
        f"{mcp_section}{knowledge_section}"
    )


def _os_description() -> str:
    try:
        name = platform.freedesktop_os_release().get("PRETTY_NAME")
    except OSError:
        name = None
    return name or platform.platform()


_OS_INFO = f"{_os_description()}（{platform.system()} {platform.release()}，{platform.machine()}）"


# Path-level write rules, first match wins; unmatched paths are allowed and
# served by the default backend rooted at the user's workspace. Every rule
# must stay inside a CompositeBackend route prefix: with a shell-capable
# default backend, deepagents rejects rules that span the default namespace.
READONLY_PERMISSION = FilesystemPermission(
    operations=["write"], paths=["/uploads/**", "/skills/**"], mode="deny"
)
MEMORY_PERMISSION = FilesystemPermission(
    operations=["write"], paths=["/memories/**"], mode="interrupt"
)


def _execute_interrupt(security: dict) -> bool | InterruptOnConfig | None:
    """Map the admin execute policy to an interrupt_on entry (None = no pause)."""
    policy = security.get("execute_policy", "always_ask")
    if policy == "never_ask":
        return None
    if policy == "rules":
        rules = security.get("execute_rules") or []

        def when(req: Any) -> bool:
            command = str(req.tool_call["args"].get("command", ""))
            for rule in rules:
                if fnmatchcase(command, rule.get("pattern", "")):
                    return rule.get("action", "ask") == "ask"
            return False  # blacklist semantics: unmatched commands run freely

        return InterruptOnConfig(
            allowed_decisions=["approve", "reject", "edit"], when=when
        )
    return True


def _approval_config(
    permission_mode: str, security: dict
) -> tuple[list[FilesystemPermission], dict | None]:
    """Build (permissions, interrupt_on) for the conversation's mode.

    allow_all skips every approval but keeps the read-only baseline.
    write_file / edit_file interrupts are generated from the permissions;
    explicit interrupt_on entries win per tool name.
    """
    if permission_mode == PermissionMode.ALLOW_ALL:
        return [READONLY_PERMISSION], None
    permissions = [READONLY_PERMISSION]
    if security.get("memory_write_approval", True):
        permissions.append(MEMORY_PERMISSION)
    interrupt_on: dict[str, Any] = {}
    execute = _execute_interrupt(security)
    if execute is not None:
        interrupt_on["execute"] = execute
    if security.get("delete_approval", True):
        interrupt_on["delete"] = True
    if security.get("schedule_approval", True):
        # Scheduled tasks run autonomously later: gate their mutations, but
        # let the read-only list action through without approval.
        interrupt_on["manage_scheduled_task"] = InterruptOnConfig(
            allowed_decisions=["approve", "reject", "edit"],
            when=lambda req: req.tool_call["args"].get("action") != "list",
        )
    return permissions, interrupt_on or None


class AgentFactory:
    def __init__(self, checkpointer: Any, store: Any, max_cached: int = 64) -> None:
        self.checkpointer = checkpointer
        self.store = store
        self.max_cached = max_cached
        self._kb_versions: dict[int, int] = {}
        self._cache: OrderedDict[tuple, Any] = OrderedDict()

    def bump_knowledge(self, user_id: int) -> None:
        """Invalidate the user's cached agents after a knowledge base change.

        Base names are baked into the system prompt at build time and live on
        disk, so they are versioned per user rather than fingerprinted per call.
        """
        self._kb_versions[user_id] = self._kb_versions.get(user_id, 0) + 1

    async def get(
        self,
        user_id: int,
        conversation_id: int,
        config: ModelConfig,
        skills_enabled: bool = False,
        mcp_servers: list[McpServer] | None = None,
        permission_mode: str = PermissionMode.ASK,
        security: dict | None = None,
        workdir: str = "",
    ) -> Any:
        security = security or {}
        # Every build input is part of the key, so toggling one rebuilds the
        # agent on the next run (sandbox readiness too, since sandboxed depends
        # on it) and nothing else is invalidated. The workdir is included
        # because backends are built around it.
        sandboxed = security.get("sandbox_enabled", True) and await ensure_sandbox_ready()
        key = (
            user_id,
            conversation_id,
            config.id,
            config.updated_at.isoformat() if config.updated_at else "",
            skills_enabled,
            servers_fingerprint(mcp_servers or []),
            self._kb_versions.get(user_id, 0),
            json.dumps(security, sort_keys=True, separators=(",", ":")),
            permission_mode,
            sandboxed,
            workdir,
        )
        agent = self._cache.get(key)
        if agent is not None:
            self._cache.move_to_end(key)
            return agent
        agent = await self._build(
            user_id,
            conversation_id,
            config,
            skills_enabled,
            mcp_servers or [],
            permission_mode,
            security,
            sandboxed,
            workdir,
        )
        self._cache[key] = agent
        while len(self._cache) > self.max_cached:
            self._cache.popitem(last=False)
        return agent

    async def _build(
        self,
        user_id: int,
        conversation_id: int,
        config: ModelConfig,
        skills_enabled: bool,
        mcp_servers: list[McpServer],
        permission_mode: str,
        security: dict,
        sandboxed: bool,
        workdir: str,
    ) -> Any:
        # Thinking params are injected per provider; params_json overrides them.
        model_kwargs = merge_model_kwargs(
            thinking_kwargs(config.provider, config.thinking),
            config.params_json or {},
        )
        if config.max_output_tokens:
            model_kwargs.setdefault("max_tokens", config.max_output_tokens)
        if config.max_input_tokens:
            # Feeds deepagents' summarization defaults: fraction-based trigger
            # (85%) / keep (10%) instead of the fixed 170k-token fallback.
            model_kwargs["profile"] = {"max_input_tokens": config.max_input_tokens}
        model = ChatOpenAICompat(
            base_url=config.base_url,
            api_key=decrypt_secret(config.api_key_enc),
            model=config.model_name,
            streaming=True,
            **model_kwargs,
        )
        workspace = settings.workspace_dir(user_id)
        workspace.mkdir(parents=True, exist_ok=True)
        # The conversation's start directory. Recreated when deleted after the
        # conversation was bound: the bind mount exposes it at once, so
        # `docker exec -w` never fails on a missing path.
        start_dir = workspace / workdir if workdir else workspace
        start_dir.mkdir(parents=True, exist_ok=True)
        uploads = settings.uploads_dir(user_id)
        uploads.mkdir(parents=True, exist_ok=True)
        # Shell execution is not path-routable: CompositeBackend always
        # delegates execute() to the default backend. Sandboxed mode runs it
        # in a per-user Docker container; otherwise it falls back to the host
        # shell. Both start in the conversation's directory while the
        # /workspace/ root stays the user's workspace.
        default = (
            DockerSandbox(
                workspace,
                user_id=user_id,
                uploads_dir=uploads,
                skills_dir=enabled_view_dir(),
                network=security.get("sandbox_network", True),
                workdir=workdir,
            )
            if sandboxed
            else LocalShellBackend(
                root_dir=str(start_dir),
                virtual_mode=True,
                inherit_env=True,
            )
        )
        backend = CompositeBackend(
            default=default,
            routes={
                "/memories/": StoreBackend(
                    store=self.store,
                    namespace=lambda rt: ("memories", str(user_id)),
                ),
                "/workspace/": FilesystemBackend(
                    root_dir=str(workspace), virtual_mode=True
                ),
                "/uploads/": FilesystemBackend(
                    root_dir=str(uploads), virtual_mode=True
                ),
                "/skills/": FilesystemBackend(
                    root_dir=str(enabled_view_dir()), virtual_mode=True
                ),
            },
        )
        mcp_groups = await load_enabled_tool_groups(mcp_servers)
        # The retrieval tool is always injected: with zero bases it returns
        # an authoritative "no knowledge base yet" note, so questions about
        # KB state never fall back to guessing from workspace source copies.
        kb_metas = await asyncio.to_thread(list_base_metas, user_id)
        tools = [
            ask_user,
            make_schedule_tool(user_id, conversation_id),
            make_knowledge_tool(user_id),
            *(tool for group in mcp_groups.values() for tool in group),
        ]
        permissions, interrupt_on = _approval_config(permission_mode, security)
        return create_deep_agent(
            model=model,
            tools=tools,
            system_prompt=_system_prompt(
                sandboxed,
                workdir,
                _mcp_prompt_section(mcp_groups),
                _knowledge_prompt_section(kb_metas),
            ),
            # write_todos is opt-in since deepagents 0.7; the frontend plan
            # blocks and EventTranslator depend on it being present.
            middleware=[
                TodoListMiddleware(),
                create_summarization_tool_middleware(model, backend),
            ],
            memory=["/memories/AGENTS.md"],
            skills=["/skills/"] if skills_enabled else None,
            backend=backend,
            store=self.store,
            checkpointer=self.checkpointer,
            permissions=permissions,
            interrupt_on=interrupt_on,
        )