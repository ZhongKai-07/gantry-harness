// Shared API types mirroring backend schemas + the SSE block protocol.

export interface User {
  id: number;
  username: string;
  nickname: string;
  role: 'admin' | 'member';
  created_at: string;
}

export interface TokenPair {
  access_token: string;
  refresh_token: string;
  token_type: string;
  user: User;
}

export interface ModelConfig {
  id: number;
  kind: 'chat' | 'embedding' | 'image';
  name: string;
  base_url: string;
  api_key_masked: string;
  model_name: string;
  params_json: Record<string, unknown>;
  embed_dim: number | null;
  provider: string;
  input_modalities: ('text' | 'image')[] | null;
  max_input_tokens: number | null;
  max_output_tokens: number | null;
  thinking: 'default' | 'on' | 'off';
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface ModelProvider {
  id: string;
  label: string;
  thinking_supported: boolean;
}

export interface LocalModelInfo {
  id: string;
  label: string;
  dim: number;
  max_length: number;
}

export interface ModelTestResult {
  ok: boolean;
  latency_ms: number;
  detail: string;
  embed_dim: number | null;
}

export type PermissionMode = 'ask' | 'allow_all';

export interface Conversation {
  id: number;
  title: string;
  model_config_id: number | null;
  permission_mode: PermissionMode;
  /** 会话的工作目录，相对工作区根（'' = 根目录）；会话创建后固定不变。 */
  workdir: string;
  created_at: string;
  last_message_at: string | null;
}

export type BlockStatus = 'running' | 'ok' | 'error' | 'stopped';

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface ApprovalRequest {
  tool_name: string;
  args: Record<string, unknown>;
  description?: string;
}

interface BlockBase {
  id: string;
  parent_block_id?: string;
}

/** 工具调用产出的文件（write/edit 的目标文件，或 execute 在工作区新建/修改的文件）。 */
export interface GeneratedFile {
  root: string;
  path: string;
  name: string;
}

export type Block =
  | (BlockBase & { type: 'reasoning'; text: string; text_truncated?: boolean })
  | (BlockBase & { type: 'text'; text: string })
  | (BlockBase & { type: 'notice'; text: string })
  | (BlockBase & {
      type: 'tool';
      tool_call_id: string;
      name: string;
      kind: string;
      args: Record<string, unknown>;
      /** History payload dropped oversized args; fetch the full block on expand. */
      args_truncated?: boolean;
      status: BlockStatus;
      result?: string;
      result_truncated?: boolean;
      duration_ms?: number;
      /** 本次调用产出/修改的文件，前端渲染为可点击的文件 chip。 */
      files?: GeneratedFile[];
    })
  | (BlockBase & { type: 'plan'; todos: TodoItem[] })
  | (BlockBase & {
      type: 'subagent';
      tool_call_id: string;
      name: string;
      description: string;
      status: BlockStatus;
      result?: string;
      duration_ms?: number;
    })
  | (BlockBase & {
      type: 'interrupt';
      interrupt_id: string;
      kind: 'user_input' | 'tool_approval' | 'recursion_limit';
      prompt?: string;
      questions?: string[];
      requests?: ApprovalRequest[];
      /** 后端内部标记（决定应答格式），前端不读取。 */
      per_call?: boolean;
      /** recursion_limit: 本次运行的步数上限与已发生的工具调用数。 */
      limit?: number;
      tool_calls?: number;
      resolved: boolean;
      decision?: string | null;
      answer?: string;
    })
  | (BlockBase & { type: 'attachments'; files: UploadedFile[] });

export type MessageStatus = 'running' | 'done' | 'stopped' | 'error';

export interface Message {
  id: number;
  conversation_id: number;
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  blocks_json: Block[] | null;
  status: MessageStatus;
  usage_json: { input_tokens: number; output_tokens: number; total_tokens: number } | null;
  created_at: string;
  /** Error text for failed runs (persisted server-side). */
  error?: string | null;
}

export interface RunInfo {
  id: number;
  conversation_id: number;
  message_id: number | null;
  status: 'running' | 'waiting_user' | 'done' | 'stopped' | 'error';
  error: string | null;
  started_at: string;
  ended_at: string | null;
}

export interface SystemSettings {
  registration_open: boolean;
  demo_mode: boolean;
}

export interface ExecuteRule {
  pattern: string;
  action: 'ask' | 'allow';
}

export interface SecuritySettings {
  execute_policy: 'always_ask' | 'rules' | 'never_ask';
  execute_rules: ExecuteRule[];
  delete_approval: boolean;
  memory_write_approval: boolean;
  schedule_approval: boolean;
  sandbox_enabled: boolean;
  sandbox_network: boolean;
}

export interface ScheduledTask {
  id: number;
  conversation_id: number;
  conversation_title: string;
  name: string;
  prompt: string;
  cron: string;
  schedule_text: string;
  run_once: boolean;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_run_status: 'done' | 'error' | 'skipped' | 'waiting_user' | 'stopped' | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface UploadedFile {
  id: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'document';
}

export interface Skill {
  id: number;
  name: string;
  description: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface SkillContent {
  meta: Record<string, unknown>;
  content: string;
}

export type McpTransport = 'sse' | 'streamable_http';

export interface McpServer {
  id: number;
  name: string;
  transport: McpTransport;
  config_json: {
    url?: string;
    headers?: Record<string, string>;
  };
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface McpTestResult {
  ok: boolean;
  tools: string[];
  detail: string;
}

export interface McpToolInfo {
  name: string;
  description: string;
  input_schema: {
    properties?: Record<string, { type?: string; description?: string }>;
    required?: string[];
  };
}

export interface McpToolsResult {
  ok: boolean;
  detail: string;
  tools: McpToolInfo[];
}

// ---------- SSE protocol ----------

export type SSEEvent =
  | { type: 'run_started'; payload: { message_id: number } }
  | { type: 'reasoning_delta'; payload: { block_id: string; text: string } }
  | { type: 'content_delta'; payload: { block_id: string; text: string } }
  | {
      type: 'tool_call_start';
      payload: {
        block_id: string;
        tool_call_id: string;
        name: string;
        kind: string;
        args: Record<string, unknown>;
      };
    }
  | {
      type: 'tool_call_end';
      payload: {
        block_id: string;
        /** stopped only appears when replaying persisted blocks. */
        status: 'ok' | 'error' | 'stopped';
        result_summary: string;
        duration_ms: number;
        files?: GeneratedFile[];
      };
    }
  | { type: 'plan_update'; payload: { block_id: string; todos: TodoItem[] } }
  | { type: 'notice'; payload: { block_id: string; text: string } }
  | {
      type: 'subagent_start';
      payload: { block_id: string; name: string; description: string };
    }
  | {
      type: 'interrupt';
      payload: {
        interrupt_id: string;
        kind: 'user_input' | 'tool_approval' | 'recursion_limit';
        prompt?: string;
        questions?: string[];
        requests?: ApprovalRequest[];
        per_call?: boolean;
        limit?: number;
        tool_calls?: number;
      };
    }
  | {
      type: 'interrupt_resolved';
      payload: { interrupt_id: string; decision: string; answer?: string | null };
    }
  | { type: 'run_done'; payload: { usage: Message['usage_json'] } }
  | { type: 'run_stopped'; payload: Record<string, never> }
  | { type: 'run_error'; payload: { message: string } };

export type SSEEnvelope = SSEEvent & { run_id: number; seq: number; ts: number };

export interface UsageStats {
  memory: { total: number; used: number; percent: number };
  disk: { total: number; used: number; percent: number };
}

// ---------- knowledge bases ----------

export type KnowledgeDocStatus = 'pending' | 'indexing' | 'done' | 'error';

export interface KnowledgeDoc {
  id: string;
  name: string;
  size: number;
  chunks: number;
  triples: number;
  graph_error: string | null;
  status: KnowledgeDocStatus;
  error: string | null;
  created_at: string;
}

export interface KnowledgeBase {
  id: string;
  name: string;
  description: string;
  doc_count: number;
  chunk_count: number;
  graph_enabled: boolean;
  triple_count: number;
  embedding_model: string;
  needs_reindex: boolean;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeBaseDetail extends KnowledgeBase {
  documents: KnowledgeDoc[];
}

export interface KnowledgeSearchHit {
  base: string;
  document: string;
  text: string;
  score: number;
  via: 'vector' | 'graph';
  relations: string[];
}

export interface KnowledgeSearchResult {
  hits: KnowledgeSearchHit[];
  notes: string[];
}