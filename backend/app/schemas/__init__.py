"""Pydantic request / response schemas."""

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.models import (
    DocStatus,
    FileKind,
    InputModality,
    InterruptDecision,
    McpTransport,
    ModelKind,
    PermissionMode,
    ThinkingMode,
)


# ---------- auth ----------

# 1-6 Chinese characters; shared by register and profile update.
NICKNAME_PATTERN = r"^[\u4e00-\u9fa5]{1,6}$"


class RegisterRequest(BaseModel):
    # Account is an email address, stored in the `username` column.
    username: str = Field(max_length=64, pattern=r"^[\w.+-]+@[\w-]+(\.[\w-]+)+$")
    nickname: str = Field(pattern=NICKNAME_PATTERN)
    password: str = Field(min_length=6, max_length=128)


class LoginRequest(BaseModel):
    # No format check: the seeded admin account is not an email.
    username: str
    password: str


class RefreshRequest(BaseModel):
    refresh_token: str


class PasswordChangeRequest(BaseModel):
    """Profile update: nickname and/or password; password pair optional."""

    old_password: str | None = None
    new_password: str | None = Field(default=None, min_length=6, max_length=128)
    nickname: str | None = Field(default=None, pattern=NICKNAME_PATTERN)


class UserOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    username: str
    nickname: str
    role: str
    created_at: datetime


class TokenPair(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str = "bearer"
    user: UserOut


# ---------- model configs ----------


class ModelConfigCreate(BaseModel):
    kind: ModelKind
    name: str = Field(min_length=1, max_length=64)
    base_url: str = Field(min_length=1, max_length=255)
    api_key: str = Field(min_length=1)
    model_name: str = Field(min_length=1, max_length=128)
    params_json: dict[str, Any] = Field(default_factory=dict)
    embed_dim: int | None = Field(default=None, ge=1)
    provider: str = Field(default="other", max_length=32)
    input_modalities: list[InputModality] | None = None
    max_input_tokens: int | None = Field(default=None, ge=1)
    max_output_tokens: int | None = Field(default=None, ge=1)
    thinking: ThinkingMode = ThinkingMode.DEFAULT
    is_default: bool = False


class ModelConfigUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    base_url: str | None = Field(default=None, min_length=1, max_length=255)
    api_key: str | None = None  # None = keep existing
    model_name: str | None = Field(default=None, min_length=1, max_length=128)
    params_json: dict[str, Any] | None = None
    embed_dim: int | None = Field(default=None, ge=1)
    provider: str | None = Field(default=None, max_length=32)
    input_modalities: list[InputModality] | None = None
    max_input_tokens: int | None = Field(default=None, ge=1)
    max_output_tokens: int | None = Field(default=None, ge=1)
    thinking: ThinkingMode | None = None
    is_default: bool | None = None


class ModelConfigOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    kind: ModelKind
    name: str
    base_url: str
    api_key_masked: str = ""  # populated by the API layer after decryption
    model_name: str
    params_json: dict[str, Any]
    embed_dim: int | None
    provider: str
    input_modalities: list[InputModality] | None
    max_input_tokens: int | None
    max_output_tokens: int | None
    thinking: ThinkingMode
    is_default: bool
    created_at: datetime
    updated_at: datetime


class ModelProviderOut(BaseModel):
    id: str
    label: str
    thinking_supported: bool


class LocalModelOut(BaseModel):
    """Vendored ONNX encoder offered when provider=local."""

    id: str
    label: str
    dim: int
    max_length: int


class ModelTestResult(BaseModel):
    ok: bool
    latency_ms: int
    detail: str = ""
    embed_dim: int | None = None


# ---------- conversations / messages ----------


class ConversationCreate(BaseModel):
    title: str = Field(default="新对话", max_length=128)
    model_config_id: int | None = None
    permission_mode: PermissionMode = PermissionMode.ASK
    # Shell start directory relative to the workspace root ("" = root).
    # Fixed here for the conversation's lifetime; there is no update path.
    workdir: str = Field(default="", max_length=512)


class ConversationUpdate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=128)
    model_config_id: int | None = None
    permission_mode: PermissionMode | None = None


class ConversationOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    title: str
    model_config_id: int | None
    permission_mode: PermissionMode
    workdir: str
    created_at: datetime
    last_message_at: datetime | None


class MessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    conversation_id: int
    seq: int
    role: str
    content: str
    blocks_json: list[dict[str, Any]] | None
    status: str
    error: str | None = None
    usage_json: dict[str, Any] | None
    created_at: datetime


class ChatRequest(BaseModel):
    content: str = Field(min_length=1, max_length=32000)
    attachments: list["AttachmentRef"] = Field(default_factory=list, max_length=8)


class AttachmentRef(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    name: str = Field(default="", max_length=255)
    mime: str = Field(default="", max_length=128)
    kind: FileKind = FileKind.DOCUMENT


class UploadOut(BaseModel):
    id: str
    name: str
    mime: str
    size: int
    kind: FileKind


class ResumeRequest(BaseModel):
    interrupt_id: str
    decision: InterruptDecision
    edited_args: dict[str, Any] | None = None
    # A batched approval lists several requests; the edit applies to this one.
    edit_index: int = Field(default=0, ge=0)
    answer: str | None = None


class RunOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    conversation_id: int
    message_id: int | None
    status: str
    error: str | None
    started_at: datetime
    ended_at: datetime | None


# ---------- system settings ----------


class SystemSettingsOut(BaseModel):
    registration_open: bool = True
    # Read-only server flag (GANTRY_DEMO_MODE); not part of SystemSettingsUpdate
    # so the web UI cannot toggle it.
    demo_mode: bool = True


class SystemSettingsUpdate(BaseModel):
    registration_open: bool | None = None


# ---------- security settings ----------


class ExecuteRule(BaseModel):
    """Glob pattern matched against the full shell command; first hit wins."""

    pattern: str = Field(min_length=1, max_length=255)
    action: Literal["ask", "allow"] = "ask"


class SecuritySettings(BaseModel):
    execute_policy: Literal["always_ask", "rules", "never_ask"] = "always_ask"
    execute_rules: list[ExecuteRule] = Field(default_factory=list, max_length=100)
    delete_approval: bool = True
    memory_write_approval: bool = True
    schedule_approval: bool = True
    sandbox_enabled: bool = True
    sandbox_network: bool = True


# ---------- scheduled tasks ----------


class ScheduledTaskOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    conversation_id: int
    conversation_title: str = ""  # populated by the API layer via join
    name: str
    prompt: str
    cron: str
    schedule_text: str
    run_once: bool
    enabled: bool
    next_run_at: datetime | None
    last_run_at: datetime | None
    last_run_status: str | None
    last_error: str | None
    created_at: datetime
    updated_at: datetime


class ScheduledTaskUpdate(BaseModel):
    """Creation is chat-tool only; the page may edit / pause / resume."""

    name: str | None = Field(default=None, min_length=1, max_length=64)
    prompt: str | None = Field(default=None, min_length=1, max_length=32000)
    cron: str | None = Field(default=None, min_length=1, max_length=64)
    enabled: bool | None = None


# ---------- skills / mcp ----------


class SkillOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    description: str
    enabled: bool
    created_at: datetime
    updated_at: datetime


class SkillContentOut(BaseModel):
    meta: dict
    content: str


class McpServerCreate(BaseModel):
    name: str = Field(min_length=1, max_length=64, pattern=r"^[\w.-]+$")
    transport: McpTransport
    config_json: dict[str, Any]
    enabled: bool = True


class McpServerUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    transport: McpTransport | None = None
    config_json: dict[str, Any] | None = None
    enabled: bool | None = None


class McpServerOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    name: str
    transport: McpTransport
    config_json: dict[str, Any]
    enabled: bool
    created_at: datetime
    updated_at: datetime


class McpTestResult(BaseModel):
    ok: bool
    tools: list[str] = Field(default_factory=list)
    detail: str = ""


class McpToolInfo(BaseModel):
    name: str
    description: str = ""
    input_schema: dict[str, Any] = Field(default_factory=dict)


class McpToolsResult(BaseModel):
    ok: bool
    detail: str = ""
    tools: list[McpToolInfo] = Field(default_factory=list)


class McpConnectionTest(BaseModel):
    transport: McpTransport
    config_json: dict[str, Any]


# ---------- knowledge bases ----------


class KnowledgeBaseCreate(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    description: str = Field(default="", max_length=255)
    graph_enabled: bool = False


class KnowledgeBaseUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=64)
    description: str | None = Field(default=None, max_length=255)
    graph_enabled: bool | None = None


class KnowledgeDocOut(BaseModel):
    id: str
    name: str
    size: int
    chunks: int
    # Graph sidecar state; 0/None on bases with the graph disabled.
    triples: int = 0
    graph_error: str | None = None
    status: DocStatus
    error: str | None = None
    created_at: str


class KnowledgeBaseOut(BaseModel):
    id: str
    name: str
    description: str
    doc_count: int
    chunk_count: int
    graph_enabled: bool = False
    triple_count: int = 0
    embedding_model: str
    # True when the default embedding model changed since ingest; retrieval
    # skips the base until it is reindexed.
    needs_reindex: bool = False
    created_at: str
    updated_at: str


class KnowledgeBaseDetailOut(KnowledgeBaseOut):
    documents: list[KnowledgeDocOut]


class KnowledgeSearchRequest(BaseModel):
    query: str = Field(min_length=1, max_length=1000)
    k: int = Field(default=5, ge=1, le=20)


class KnowledgeSearchHit(BaseModel):
    base: str
    document: str
    text: str
    score: float
    via: Literal["vector", "graph"] = "vector"
    relations: list[str] = Field(default_factory=list)


class KnowledgeSearchResult(BaseModel):
    hits: list[KnowledgeSearchHit] = Field(default_factory=list)
    notes: list[str] = Field(default_factory=list)