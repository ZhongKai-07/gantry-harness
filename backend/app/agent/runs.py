"""In-process run management.

One active run per conversation. A run owns an event buffer plus live
subscribers (SSE connections); disconnecting a subscriber does NOT stop the
run -- only the explicit stop endpoint does.
"""

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime

from app.models import MessageStatus, RunStatus
from app.services.scheduling import utcnow

log = logging.getLogger(__name__)

FinalizeFn = Callable[[str, str | None], Awaitable[None]]

# Single source of truth for terminal transitions, shared with chat persistence.
TERMINAL_STATUS = {
    "run_done": RunStatus.DONE,
    "run_stopped": RunStatus.STOPPED,
    "run_error": RunStatus.ERROR,
}
TERMINAL_EVENT = {status: event for event, status in TERMINAL_STATUS.items()}
MESSAGE_STATUS = {
    RunStatus.DONE: MessageStatus.DONE,
    RunStatus.STOPPED: MessageStatus.STOPPED,
    RunStatus.ERROR: MessageStatus.ERROR,
}


@dataclass
class RunHandle:
    run_id: int
    conversation_id: int
    message_id: int
    user_id: int = 0
    status: str = RunStatus.RUNNING
    # Effective approval mode of THIS run (a scheduled run overrides the
    # conversation's): resume must rebuild the agent with the same mode, so
    # the policy never changes mid-run.
    permission_mode: str | None = None
    finalize: FinalizeFn | None = None
    task: asyncio.Task | None = None
    buffer: list[dict] = field(default_factory=list)
    subscribers: set[asyncio.Queue] = field(default_factory=set)
    pending_interrupts: dict[str, dict] = field(default_factory=dict)
    started_at: datetime = field(default_factory=utcnow)
    ended_at: datetime | None = None
    error: str | None = None
    finished_at: float | None = None  # monotonic clock, for retention pruning
    _seq: int = 0
    _finalized: bool = False

    @property
    def active(self) -> bool:
        return self.status in RunStatus.ACTIVE

    def publish(self, event_type: str, payload: dict | None = None) -> None:
        self._seq += 1
        event = {
            "type": event_type,
            "run_id": self.run_id,
            "seq": self._seq,
            "ts": int(time.time() * 1000),
            "payload": payload or {},
        }
        self.buffer.append(event)
        for queue in list(self.subscribers):
            queue.put_nowait(event)
        if event_type in TERMINAL_STATUS:
            self.status = TERMINAL_STATUS[event_type]
            self.ended_at = utcnow()
            self.finished_at = time.monotonic()
            self._close_subscribers()

    def _close_subscribers(self) -> None:
        for queue in list(self.subscribers):
            queue.put_nowait(None)  # sentinel: stream finished
        self.subscribers.clear()

    def subscribe(self) -> asyncio.Queue:
        queue: asyncio.Queue = asyncio.Queue()
        for event in self.buffer:
            queue.put_nowait(event)
        if self.active:
            self.subscribers.add(queue)
        else:
            queue.put_nowait(None)
        return queue

    def unsubscribe(self, queue: asyncio.Queue) -> None:
        self.subscribers.discard(queue)

    async def finish(self, status: str, error: str | None = None) -> None:
        """Idempotent terminal transition; persists via the finalize callback."""
        if self._finalized:
            return
        self._finalized = True
        self.error = error
        if self.finalize is None:
            return
        try:
            await self.finalize(status, error)
        except Exception:  # noqa: BLE001 - persistence failure must not lock the run
            log.exception("run finalize failed (run=%s)", self.run_id)
            # Still emit the terminal event so subscribers close and the
            # conversation accepts new runs; restart sweeps the DB record.
            payload = (
                {"message": error or "运行失败"} if status == RunStatus.ERROR else {}
            )
            self.publish(TERMINAL_EVENT[status], payload)


class RunManager:
    """Terminal handles linger for a grace period (late SSE subscribers,
    run-status polling), then are pruned so buffers don't accumulate."""

    def __init__(self, retention_seconds: float = 300.0) -> None:
        self._runs: dict[int, RunHandle] = {}
        self._locks: dict[int, asyncio.Lock] = {}
        self._retention = retention_seconds
        # Bumped on every run registration so an execute snapshot window can
        # detect runs that started (and possibly ended) entirely inside it.
        self._user_epochs: dict[int, int] = {}

    def lock(self, conversation_id: int) -> asyncio.Lock:
        """Serializes start/resume so check-then-register stays atomic."""
        if conversation_id not in self._locks:
            self._locks[conversation_id] = asyncio.Lock()
        return self._locks[conversation_id]

    def get(self, conversation_id: int) -> RunHandle | None:
        return self._runs.get(conversation_id)

    def get_active(self, conversation_id: int) -> RunHandle | None:
        handle = self._runs.get(conversation_id)
        return handle if handle is not None and handle.active else None

    def register(self, handle: RunHandle) -> None:
        if self.get_active(handle.conversation_id) is not None:
            raise RuntimeError("conversation already has an active run")
        self._prune()
        self._runs[handle.conversation_id] = handle
        self._user_epochs[handle.user_id] = self._user_epochs.get(handle.user_id, 0) + 1

    def user_activity(self, user_id: int, exclude_conversation_id: int) -> tuple[int, bool]:
        """(start epoch, another conversation of this user has an active run).

        Execute file attribution suppresses itself when either signal fires:
        a run active at the window's edges, or one that started mid-window
        (epoch bump) could have written files the diff would misattribute.
        """
        others = any(
            h.user_id == user_id
            and h.conversation_id != exclude_conversation_id
            and h.active
            for h in self._runs.values()
        )
        return self._user_epochs.get(user_id, 0), others

    def discard(self, conversation_id: int) -> None:
        """Drop a handle immediately (its conversation was deleted)."""
        self._runs.pop(conversation_id, None)

    def _prune(self) -> None:
        now = time.monotonic()
        stale = [
            cid
            for cid, handle in self._runs.items()
            if handle.finished_at is not None
            and now - handle.finished_at > self._retention
        ]
        for cid in stale:
            del self._runs[cid]
            lock = self._locks.get(cid)
            if lock is not None and not lock.locked():
                del self._locks[cid]

    async def stop(self, conversation_id: int) -> bool:
        handle = self.get_active(conversation_id)
        if handle is None:
            return False
        if handle.status == RunStatus.WAITING_USER or handle.task is None:
            # Paused on an interrupt, or resume is rebuilding the task:
            # no live task to cancel, finalize directly.
            await handle.finish(RunStatus.STOPPED)
            return True
        if not handle.task.done():
            handle.task.cancel()
        return True