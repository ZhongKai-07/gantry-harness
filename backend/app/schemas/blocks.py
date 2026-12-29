"""Block protocol: the ordered unit of an assistant message.

An assistant message renders as an ordered list of blocks, persisted in
``messages.blocks_json`` and streamed over SSE. The frontend's ``Block``
union in ``frontend/src/api/types.ts`` mirrors these definitions;
``tests/test_block_contract.py`` fails when the two sides drift apart.

Common shape: every block carries ``id`` (``b1``, ``b2``, ... stable within
one message) and ``type``; blocks spawned inside a subagent additionally
carry ``parent_block_id`` pointing at the subagent card.
"""

from typing import Any, Literal, NotRequired, TypedDict

BlockStatus = Literal["running", "ok", "error", "stopped"]


class GeneratedFile(TypedDict):
    """A file a tool call produced; rendered as a clickable chip."""

    root: str  # "workspace" | "uploads"
    path: str  # relative to the root, posix style
    name: str


class TodoItem(TypedDict):
    content: str
    status: Literal["pending", "in_progress", "completed"]


class ApprovalRequest(TypedDict):
    """One pending action on a tool-approval interrupt card."""

    tool_name: str
    args: dict[str, Any]
    description: NotRequired[str]


class _BlockBase(TypedDict):
    id: str
    parent_block_id: NotRequired[str]


class TextBlock(_BlockBase):
    type: Literal["text"]
    text: str


class ReasoningBlock(_BlockBase):
    type: Literal["reasoning"]
    text: str
    text_truncated: NotRequired[bool]  # history payload capped the text


class NoticeBlock(_BlockBase):
    type: Literal["notice"]
    text: str


class ToolBlock(_BlockBase):
    type: Literal["tool"]
    tool_call_id: str
    name: str
    kind: str
    args: dict[str, Any]
    args_truncated: NotRequired[bool]  # history payload dropped oversized args
    status: BlockStatus
    result: NotRequired[str]  # preview, capped by tool_result_preview_chars
    result_truncated: NotRequired[bool]
    duration_ms: NotRequired[int]
    files: NotRequired[list[GeneratedFile]]


class PlanBlock(_BlockBase):
    """Todo list from the write_todos tool; updated in place."""

    type: Literal["plan"]
    todos: list[TodoItem]


class SubagentBlock(_BlockBase):
    type: Literal["subagent"]
    tool_call_id: str
    name: str
    description: str
    status: BlockStatus
    result: NotRequired[str]
    duration_ms: NotRequired[int]


class InterruptBlock(_BlockBase):
    """A pause waiting for the user: question, approvals or step budget.

    Kind-specific fields: ``prompt`` / ``questions`` for user_input;
    ``requests`` for tool_approval; ``limit`` / ``tool_calls`` for
    recursion_limit.
    """

    type: Literal["interrupt"]
    interrupt_id: str
    kind: Literal["user_input", "tool_approval", "recursion_limit"]
    prompt: NotRequired[str]
    questions: NotRequired[list[str]]
    requests: NotRequired[list[ApprovalRequest]]
    per_call: NotRequired[bool]  # single request answered with one Decision
    limit: NotRequired[int]  # enforced step ceiling
    tool_calls: NotRequired[int]  # tool cards so far, for the card summary
    resolved: bool
    decision: NotRequired[str | None]
    answer: NotRequired[str]


class AttachmentsBlock(_BlockBase):
    """User-uploaded files echoed on the user message."""

    type: Literal["attachments"]
    files: list[dict[str, Any]]  # AttachmentRef dicts


Block = (
    TextBlock
    | ReasoningBlock
    | NoticeBlock
    | ToolBlock
    | PlanBlock
    | SubagentBlock
    | InterruptBlock
    | AttachmentsBlock
)
