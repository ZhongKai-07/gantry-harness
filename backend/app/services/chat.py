"""Chat orchestration: run lifecycle, persistence and SSE streaming.

Dual-track persistence: LangGraph checkpoints hold agent state, while the
business ``messages`` table (blocks_json) is the single source of truth for
frontend rendering -- live and replayed history share the same block model.
"""

import asyncio
import json
import logging
import re
from collections.abc import AsyncIterator
from typing import Any
from uuid import uuid4

from langgraph.errors import GraphRecursionError
from langgraph.types import Command
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.agent.events import EventTranslator
from app.agent.runs import MESSAGE_STATUS, TERMINAL_EVENT, RunHandle, RunManager
from app.core.config import settings
from app.core.exceptions import BadRequest, Conflict, InvalidInput, NotFound
from app.db import SessionLocal
from app.models import (
    Conversation,
    FileKind,
    McpServer,
    Message,
    MessageRole,
    MessageStatus,
    ModelConfig,
    ModelKind,
    Run,
    RunStatus,
    Skill,
    User,
)
from app.schemas import AttachmentRef, ResumeRequest
from app.services.files import build_message_content
from app.services.scheduling import utcnow
from app.services.settings import get_security_settings

log = logging.getLogger(__name__)


def thread_id(user_id: int, conversation_id: int) -> str:
    return f"{user_id}:{conversation_id}"


async def resolve_chat_model(db: AsyncSession, conv: Conversation) -> ModelConfig:
    if conv.model_config_id is not None:
        config = await db.get(ModelConfig, conv.model_config_id)
        if config is not None and config.kind == ModelKind.CHAT:
            return config
    config = await db.scalar(
        select(ModelConfig).where(
            ModelConfig.kind == ModelKind.CHAT, ModelConfig.is_default.is_(True)
        )
    )
    if config is None:
        raise BadRequest("请先在设置中添加对话模型并设为默认")
    return config


async def _next_seq(db: AsyncSession, conversation_id: int) -> int:
    current = await db.scalar(
        select(func.max(Message.seq)).where(Message.conversation_id == conversation_id)
    )
    return (current or 0) + 1


async def _get_agent(
    db: AsyncSession,
    factory: Any,
    user: User,
    conv: Conversation,
    config: ModelConfig,
    permission_mode: str | None = None,
) -> Any:
    skills_count = await db.scalar(
        select(func.count()).select_from(Skill).where(Skill.enabled.is_(True))
    )
    mcp_servers = list(
        (await db.scalars(select(McpServer).where(McpServer.enabled.is_(True)))).all()
    )
    security = await get_security_settings(db)
    return await factory.get(
        user.id,
        conv.id,
        config,
        bool(skills_count),
        mcp_servers,
        permission_mode=permission_mode or conv.permission_mode,
        security=security,
        workdir=conv.workdir,
    )


def _make_finalize(handle: RunHandle, translator: EventTranslator):
    async def finalize(status_value: str, error: str | None = None) -> None:
        notice: dict | None = None
        if status_value == RunStatus.STOPPED:
            translator.mark_unfinished("stopped")
        elif status_value == RunStatus.ERROR:
            translator.mark_unfinished("error")
        elif status_value == RunStatus.DONE:
            # A normal end with no reply text (e.g. provider content filter
            # returning empty content) must still show a friendly hint.
            text = translator.empty_reply_notice()
            if text:
                notice = translator.add_notice(text)
        async with SessionLocal() as db:
            await db.execute(
                update(Message)
                .where(Message.id == handle.message_id)
                .values(
                    content=translator.content_text(),
                    blocks_json=translator.blocks,
                    status=MESSAGE_STATUS[status_value],
                    error=error,
                    usage_json=translator.usage,
                )
            )
            await db.execute(
                update(Run)
                .where(Run.id == handle.run_id)
                .values(status=status_value, error=error, ended_at=utcnow())
            )
            await db.execute(
                update(Conversation)
                .where(Conversation.id == handle.conversation_id)
                .values(last_message_at=utcnow())
            )
            await db.commit()
        terminal_payload = {
            RunStatus.DONE: {"usage": translator.usage},
            RunStatus.STOPPED: {},
            RunStatus.ERROR: {"message": error or "运行失败"},
        }[status_value]
        if notice is not None:
            handle.publish("notice", {"block_id": notice["id"], "text": notice["text"]})
        handle.publish(TERMINAL_EVENT[status_value], terminal_payload)

    return finalize


async def _persist_progress(handle: RunHandle, translator: EventTranslator) -> None:
    """Save blocks mid-run (interrupt pause) without ending the message."""
    async with SessionLocal() as db:
        await db.execute(
            update(Message)
            .where(Message.id == handle.message_id)
            .values(blocks_json=translator.blocks, content=translator.content_text())
        )
        await db.execute(
            update(Run).where(Run.id == handle.run_id).values(status=handle.status)
        )
        await db.commit()


def _extract_interrupts(state: Any) -> list[Any]:
    interrupts = getattr(state, "interrupts", None)
    if interrupts:
        return list(interrupts)
    found = []
    for task in getattr(state, "tasks", ()) or ():
        found.extend(getattr(task, "interrupts", ()) or ())
    return found


_RECURSION_LIMIT_RE = re.compile(r"Recursion limit of (\d+)")


def _is_recursion_error(exc: BaseException) -> bool:
    """GraphRecursionError, or a wrapper carrying its canonical message
    (middleware / runnable nesting may re-raise the original as a cause)."""
    return isinstance(exc, GraphRecursionError) or bool(
        _RECURSION_LIMIT_RE.search(str(exc))
    )


async def _pause_on_recursion_limit(
    handle: RunHandle, translator: EventTranslator, limit: int
) -> bool:
    """Step budget exhausted is a pause, not a failure: the checkpoint keeps
    the pending super-steps, so the user may continue from here (resume with
    no input) or cancel. ``limit`` is the ceiling that was actually enforced,
    shown on the card. Returns False if the pause itself could not be set
    up, in which case the caller reports a plain run error."""
    try:
        interrupt_id = f"recursion-{uuid4().hex}"
        payload = translator.add_recursion_limit(interrupt_id, limit)
        handle.pending_interrupts[interrupt_id] = payload
        handle.status = RunStatus.WAITING_USER
        # Persist before publishing: resume rebuilds its translator from these
        # blocks, and a page refresh reloads the card from the message.
        await _persist_progress(handle, translator)
        handle.publish("interrupt", payload)
        return True
    except Exception:  # noqa: BLE001 - pause failed: caller falls back to ERROR
        log.exception("recursion pause failed (run=%s)", handle.run_id)
        return False


async def _produce(
    handle: RunHandle,
    agent: Any,
    graph_input: Any,
    graph_config: dict,
    translator: EventTranslator,
) -> None:
    try:
        async for item in agent.astream_events(
            graph_input, config=graph_config, version="v2", subgraphs=True
        ):
            if isinstance(item, tuple):
                namespace, event = item
            else:
                namespace, event = (), item
            for event_type, payload in await translator.atranslate(event, namespace):
                handle.publish(event_type, payload)

        state = await agent.aget_state(graph_config)
        interrupts = _extract_interrupts(state)
        if interrupts:
            handle.status = RunStatus.WAITING_USER
            payloads = []
            for intr in interrupts:
                payload = translator.add_interrupt(intr.id, intr.value)
                handle.pending_interrupts[intr.id] = payload
                payloads.append(payload)
            # Persist before publishing: a fast resume must read committed blocks.
            await _persist_progress(handle, translator)
            for payload in payloads:
                handle.publish("interrupt", payload)
        else:
            await handle.finish(RunStatus.DONE)
    except asyncio.CancelledError:
        await asyncio.shield(handle.finish(RunStatus.STOPPED))
        raise
    except Exception as exc:  # noqa: BLE001 - report any provider/runtime error
        if _is_recursion_error(exc) and await _pause_on_recursion_limit(
            handle, translator, graph_config.get("recursion_limit", settings.recursion_limit)
        ):
            return
        log.exception("agent run failed (run=%s)", handle.run_id)
        await handle.finish(RunStatus.ERROR, str(exc))


async def start_chat(
    factory: Any,
    manager: RunManager,
    db: AsyncSession,
    user: User,
    conv: Conversation,
    content: str,
    attachments: list[AttachmentRef] | None = None,
    permission_mode: str | None = None,
) -> RunHandle:
    """permission_mode overrides the conversation's mode for this run only
    (scheduled tasks fire unattended and default to allow_all)."""
    # Serialize with resume / other starts: the active-check and register must
    # not be separated by awaits, or concurrent sends leave orphan messages.
    async with manager.lock(conv.id):
        if manager.get_active(conv.id) is not None:
            raise Conflict("当前对话正在回答中")
        model_config = await resolve_chat_model(db, conv)
        # Gate image input by the model's declared modalities (None = text+image).
        modalities = model_config.input_modalities or ["text", "image"]
        if "image" not in modalities and any(
            a.kind == FileKind.IMAGE for a in attachments or []
        ):
            raise InvalidInput(
                f"当前模型「{model_config.name}」不支持图片输入，请移除图片或更换模型",
            )
        agent = await _get_agent(db, factory, user, conv, model_config, permission_mode)

        attachment_dicts = [a.model_dump() for a in (attachments or [])]
        # Heavy IO (PDF/docx extraction, image base64) off the event loop.
        message_content = await asyncio.to_thread(
            build_message_content, user.id, content, attachment_dicts
        )
        seq = await _next_seq(db, conv.id)
        user_msg = Message(
            conversation_id=conv.id,
            user_id=user.id,
            seq=seq,
            role=MessageRole.USER,
            content=content,
            blocks_json=(
                [{"type": "attachments", "files": attachment_dicts}]
                if attachment_dicts
                else None
            ),
            status=MessageStatus.DONE,
        )
        assistant_msg = Message(
            conversation_id=conv.id,
            user_id=user.id,
            seq=seq + 1,
            role=MessageRole.ASSISTANT,
            content="",
            blocks_json=[],
            status=MessageStatus.RUNNING,
        )
        db.add_all([user_msg, assistant_msg])
        if conv.title == "新对话":
            conv.title = content.strip().replace("\n", " ")[:24] or "新对话"
        conv.last_message_at = utcnow()
        await db.flush()
        run = Run(
            conversation_id=conv.id,
            user_id=user.id,
            message_id=assistant_msg.id,
            status=RunStatus.RUNNING,
        )
        db.add(run)
        await db.commit()

        # Tool cards carry the files they produced; execute diffs need the
        # user's workspace to snapshot around each command. The activity probe
        # suppresses attribution while another run of this user could write
        # into the snapshot window (cross-conversation file leaks).
        translator = EventTranslator(
            workspace=settings.workspace_dir(user.id),
            activity=lambda: manager.user_activity(user.id, conv.id),
        )
        handle = RunHandle(
            run_id=run.id,
            conversation_id=conv.id,
            message_id=assistant_msg.id,
            user_id=user.id,
            permission_mode=permission_mode or conv.permission_mode,
        )
        handle.finalize = _make_finalize(handle, translator)
        manager.register(handle)
        handle.publish("run_started", {"message_id": assistant_msg.id})

        graph_config = {
            "configurable": {"thread_id": thread_id(user.id, conv.id)},
            "recursion_limit": settings.recursion_limit,
        }
        # skills_metadata=None forces SkillsMiddleware to rescan /skills/ each run;
        # otherwise the empty list cached in this thread's checkpoint would survive
        # skill installs/enable toggles for the whole conversation.
        graph_input = {
            "messages": [{"role": "user", "content": message_content}],
            "skills_metadata": None,
        }
        # No awaits between register and task assignment: stop() never sees
        # a running handle without a live task here.
        handle.task = asyncio.create_task(
            _produce(handle, agent, graph_input, graph_config, translator)
        )
        return handle


async def _cancel_recursion_pause(
    db: AsyncSession, handle: RunHandle, body: ResumeRequest
) -> None:
    """Recursion-limit card rejected: close the card and end the run like a
    user stop, so the partial answer stays visible in the history."""
    message = await db.get(Message, handle.message_id)
    translator = EventTranslator(message.blocks_json if message else [])
    translator.resolve_interrupt(body.interrupt_id, "reject")
    handle.finalize = _make_finalize(handle, translator)
    handle.pending_interrupts.clear()
    handle.publish(
        "interrupt_resolved",
        {"interrupt_id": body.interrupt_id, "decision": "reject", "answer": None},
    )
    await handle.finish(RunStatus.STOPPED)


async def resume_run(
    factory: Any,
    manager: RunManager,
    db: AsyncSession,
    user: User,
    conv: Conversation,
    body: ResumeRequest,
) -> RunHandle:
    async with manager.lock(conv.id):
        handle = manager.get_active(conv.id)
        if handle is None or handle.status != RunStatus.WAITING_USER:
            raise Conflict("当前没有等待回答的请求")
        # The old task is done; clear it so stop() during the rebuild window
        # finalizes directly instead of "cancelling" a finished task.
        handle.task = None
        payload = handle.pending_interrupts.get(body.interrupt_id)
        if payload is None:
            raise NotFound("审批请求不存在或已处理")

        if payload["kind"] == "recursion_limit":
            if body.decision != "approve":
                await _cancel_recursion_pause(db, handle, body)
                return handle
            # Continue: no new input -- the checkpoint holds the pending steps.
            graph_input: Any = None
        elif payload["kind"] == "user_input":
            graph_input = Command(resume=body.answer or "")
        else:
            requests = payload.get("requests", [])
            if body.decision == "edit" and body.edit_index >= len(requests):
                raise InvalidInput("edit_index 超出待审批请求的范围")
            # Batched mode answers every gated call of the turn by position: the
            # edited index gets the reviewer's action and the rest are approved
            # as shown; a reject applies to all.
            decisions: list[dict] = [{"type": "approve"}] * max(len(requests), 1)
            if body.decision == "edit":
                edited = requests[body.edit_index]
                decisions[body.edit_index] = {
                    "type": "edit",
                    "edited_action": {
                        "name": edited["tool_name"],
                        "args": body.edited_args or {},
                    },
                }
            elif body.decision == "reject":
                decisions = [
                    {"type": "reject", "message": body.answer or "用户拒绝了该操作"}
                ] * len(decisions)
            # per_call mode answers a single Decision; batched mode wraps in HITLResponse.
            resume_value = (
                decisions[0] if payload.get("per_call") else {"decisions": decisions}
            )
            graph_input = Command(resume=resume_value)

        message = await db.get(Message, handle.message_id)
        translator = EventTranslator(
            message.blocks_json if message else [],
            workspace=settings.workspace_dir(user.id),
            activity=lambda: manager.user_activity(user.id, conv.id),
        )
        # Build the agent BEFORE mutating the handle: a failure here (broken
        # model config, unreachable MCP server) must leave the run paused on
        # the same interrupt so the user can retry, instead of a resolved card
        # on a RUNNING handle that will never get a task.
        model_config = await resolve_chat_model(db, conv)
        # Same approval mode as the run started with (scheduled runs override
        # the conversation's), so answering never changes the policy mid-run.
        agent = await _get_agent(db, factory, user, conv, model_config, handle.permission_mode)
        if not handle.active:
            # stop() finalized the run while the agent was being rebuilt.
            raise Conflict("回答已停止")

        translator.resolve_interrupt(
            body.interrupt_id, body.decision, body.answer
        )
        # Finalize must persist THIS segment's translator, not the start_chat one.
        handle.finalize = _make_finalize(handle, translator)
        handle.pending_interrupts.clear()
        handle.status = RunStatus.RUNNING
        handle.publish(
            "interrupt_resolved",
            {
                "interrupt_id": body.interrupt_id,
                "decision": body.decision,
                # Carried so buffer replay can rebuild the resolved card's answer.
                "answer": body.answer,
            },
        )
        await db.execute(
            update(Run).where(Run.id == handle.run_id).values(status=RunStatus.RUNNING)
        )
        await db.commit()

        graph_config = {
            "configurable": {"thread_id": thread_id(user.id, conv.id)},
            "recursion_limit": settings.recursion_limit,
        }
        handle.task = asyncio.create_task(
            _produce(handle, agent, graph_input, graph_config, translator)
        )
        return handle


async def sse_events(handle: RunHandle) -> AsyncIterator[str]:
    """Consume a run's event bus; heartbeats keep proxies from timing out."""
    queue = handle.subscribe()
    try:
        while True:
            try:
                event = await asyncio.wait_for(queue.get(), timeout=15)
            except asyncio.TimeoutError:
                yield ": ping\n\n"
                continue
            if event is None:
                break
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
    finally:
        handle.unsubscribe(queue)