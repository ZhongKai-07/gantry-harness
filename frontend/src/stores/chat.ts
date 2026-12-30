import { create } from 'zustand';
import { ApiError, api } from '../api/client';
import type {
  Block,
  Conversation,
  Message,
  ModelConfig,
  PermissionMode,
  RunInfo,
  SSEEnvelope,
  UploadedFile,
} from '../api/types';
import { settleLoadedMessage, settleRunningBlocks } from '../utils/blocks';
import { StreamSession } from './streamSession';

export type RunStatus = 'idle' | 'running' | 'waiting_user';

const CONV_PAGE_SIZE = 20;
const MSG_PAGE_SIZE = 20;

/** The fetched page, plus the open conversation when the page dropped it
 *  (paged out or filtered by the sidebar search): the header and the picker
 *  read title / workdir from the list, so it must stay reachable. */
function withActive(page: Conversation[], current: Conversation[], activeId: number | null) {
  const active = current.find((c) => c.id === activeId);
  return active && !page.some((c) => c.id === active.id) ? [active, ...page] : page;
}

export interface ChatState {
  conversations: Conversation[];
  convHasMore: boolean;
  convLoading: boolean;
  // Sidebar title keyword; empty means browsing the full history.
  convQuery: string;
  activeId: number | null;
  messages: Message[];
  msgHasMore: boolean;
  loadingMoreMessages: boolean;
  models: ModelConfig[];
  runStatus: RunStatus;
  loadingMessages: boolean;
  // Mode picked before the first message creates the conversation.
  draftPermissionMode: PermissionMode;
  // Model picked before the first message creates the conversation.
  draftModelConfigId: number | null;
  // Shell start directory picked before the first message creates the
  // conversation ('' = workspace root); fixed once the conversation exists.
  draftWorkdir: string;

  loadConversations: () => Promise<void>;
  loadMoreConversations: () => Promise<void>;
  searchConversations: (query: string) => Promise<void>;
  loadModels: () => Promise<void>;
  createConversation: () => Promise<number | null>;
  /** Resolves to false when the conversation turned out to be missing. */
  selectConversation: (id: number) => Promise<boolean>;
  loadMoreMessages: () => Promise<void>;
  checkBackendRun: () => Promise<void>;
  deleteConversation: (id: number) => Promise<void>;
  patchConversation: (
    patch: { model_config_id?: number; permission_mode?: PermissionMode },
  ) => Promise<void>;
  setDraftPermissionMode: (mode: PermissionMode) => void;
  setDraftModelConfigId: (id: number) => void;
  setDraftWorkdir: (workdir: string) => void;
  send: (content: string, attachments?: UploadedFile[]) => Promise<void>;
  stop: () => Promise<void>;
  resumeInterrupt: (
    interruptId: string,
    decision: 'approve' | 'reject' | 'edit' | 'answer',
    extra?: { answer?: string; edited_args?: Record<string, unknown>; edit_index?: number },
  ) => Promise<void>;
  newChat: () => void;
}

export const useChat = create<ChatState>((set, get) => {
  // Owns the live SSE connection, the applied-event seq and the text-delta
  // buffer; everything stream-scoped lives here instead of module globals.
  const session = new StreamSession(set);

  /** Apply one SSE event to the last assistant message of the active conversation. */
  const applyEvent = (convId: number, ev: SSEEnvelope) => {
    if (get().activeId !== convId || !session.isCurrent(convId)) return;
    // Buffer replay re-delivers events this stream already applied: skip them.
    if (!session.acceptSeq(ev)) return;

    const patchAssistant = (fn: (m: Message) => Message) => {
      set((s) => {
        const messages = [...s.messages];
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'assistant') {
            messages[i] = fn(messages[i]);
            break;
          }
        }
        return { messages };
      });
    };

    const patchBlocks = (fn: (blocks: Block[]) => Block[]) => {
      patchAssistant((m) => ({ ...m, blocks_json: fn(m.blocks_json ?? []) }));
    };

    const patchBlock = (blockId: string, patch: Partial<Block>) => {
      patchBlocks((blocks) =>
        blocks.map((b) => (b.id === blockId ? ({ ...b, ...patch } as Block) : b)),
      );
    };

    if (ev.type === 'reasoning_delta' || ev.type === 'content_delta') {
      session.bufferDelta(
        ev.payload.block_id,
        ev.type === 'reasoning_delta' ? 'reasoning' : 'text',
        ev.payload.text,
      );
      return;
    }
    // Structural events (tool cards, interrupts, terminal states...) must land
    // after the text streamed so far: flush the buffer before applying them.
    session.flush();

    switch (ev.type) {
      case 'run_started':
        set(() => ({ runStatus: 'running' }));
        patchAssistant((m) => ({ ...m, id: ev.payload.message_id }));
        break;
      case 'notice':
        patchBlocks((blocks) => {
          // Buffer replay may re-deliver the notice: dedupe by block id.
          if (blocks.some((b) => b.id === ev.payload.block_id)) return blocks;
          return [
            ...blocks,
            { id: ev.payload.block_id, type: 'notice', text: ev.payload.text } as Block,
          ];
        });
        break;
      case 'tool_call_start':
        patchBlocks((blocks) => {
          // Resume re-execution / buffer replay reuses the same card: skip.
          if (blocks.some((b) => b.id === ev.payload.block_id)) return blocks;
          return [
            ...blocks,
            {
              id: ev.payload.block_id,
              type: 'tool',
              tool_call_id: ev.payload.tool_call_id,
              name: ev.payload.name,
              kind: ev.payload.kind,
              args: ev.payload.args,
              status: 'running',
            },
          ];
        });
        break;
      case 'tool_call_end':
        patchBlock(ev.payload.block_id, {
          status: ev.payload.status,
          result: ev.payload.result_summary,
          duration_ms: ev.payload.duration_ms,
          // 本次调用产出的文件随卡片一起落地（旧事件 / 无产出时保持原样）。
          ...(ev.payload.files?.length ? { files: ev.payload.files } : {}),
        } as Partial<Block>);
        break;
      case 'plan_update':
        patchBlocks((blocks) => {
          const idx = blocks.findIndex((b) => b.id === ev.payload.block_id);
          if (idx >= 0) {
            const next = [...blocks];
            next[idx] = { ...next[idx], todos: ev.payload.todos } as Block;
            return next;
          }
          return [...blocks, { id: ev.payload.block_id, type: 'plan', todos: ev.payload.todos }];
        });
        break;
      case 'subagent_start':
        patchBlocks((blocks) => {
          if (blocks.some((b) => b.id === ev.payload.block_id)) return blocks;
          return [
            ...blocks,
            {
              id: ev.payload.block_id,
              type: 'subagent',
              tool_call_id: ev.payload.block_id,
              name: ev.payload.name,
              description: ev.payload.description,
              status: 'running',
            },
          ];
        });
        break;
      case 'interrupt': {
        // Stream replay (resume / reattach) re-delivers old interrupts: dedupe by
        // interrupt_id (DB-persisted blocks carry backend ids, not `intr-` ids).
        const last = [...get().messages].reverse().find((m) => m.role === 'assistant');
        const existing = (last?.blocks_json ?? []).find(
          (b): b is Extract<Block, { type: 'interrupt' }> =>
            b.type === 'interrupt' && b.interrupt_id === ev.payload.interrupt_id,
        );
        if (!existing) {
          set(() => ({ runStatus: 'waiting_user' }));
          patchBlocks((blocks) => [
            ...blocks,
            {
              id: `intr-${ev.payload.interrupt_id}`,
              type: 'interrupt',
              ...ev.payload,
              resolved: false,
            } as Block,
          ]);
        } else if (!existing.resolved) {
          // Replayed pause after a failed resume attempt had flipped the status
          // back to running: the card is still waiting, restore the real state.
          set(() => ({ runStatus: 'waiting_user' }));
        }
        break;
      }
      case 'interrupt_resolved': {
        patchBlocks((blocks) =>
          blocks.map((b) =>
            b.type === 'interrupt' && b.interrupt_id === ev.payload.interrupt_id
              ? {
                  ...b,
                  resolved: true,
                  decision: ev.payload.decision,
                  ...(ev.payload.answer ? { answer: ev.payload.answer } : {}),
                }
              : b,
          ),
        );
        // Replayed old interrupts may have flipped status back to waiting_user;
        // once nothing is pending the run is streaming again.
        const lastMsg = [...get().messages].reverse().find((m) => m.role === 'assistant');
        const pending = (lastMsg?.blocks_json ?? []).some(
          (b) => b.type === 'interrupt' && !b.resolved,
        );
        if (!pending && get().runStatus === 'waiting_user') {
          set(() => ({ runStatus: 'running' }));
        }
        break;
      }
      case 'run_done':
        set(() => ({ runStatus: 'idle' }));
        patchAssistant((m) => ({ ...m, status: 'done', usage_json: ev.payload.usage }));
        void get().loadConversations();
        break;
      case 'run_stopped':
        set(() => ({ runStatus: 'idle' }));
        patchAssistant((m) => ({
          ...m,
          status: 'stopped',
          blocks_json: settleRunningBlocks(m.blocks_json ?? [], 'stopped'),
        }));
        // 主动停止同样是本轮结束：标题/排序可能已变，与 run_done 同步刷新。
        void get().loadConversations();
        break;
      case 'run_error':
        set(() => ({ runStatus: 'idle' }));
        patchAssistant((m) => ({
          ...m,
          status: 'error',
          error: ev.payload.message,
          blocks_json: settleRunningBlocks(m.blocks_json ?? [], 'error'),
        }));
        void get().loadConversations();
        break;
    }
  };

  /** Server lost the run (e.g. backend restart): reload terminal state from DB. */
  const settle = async (convId: number) => {
    if (get().activeId !== convId) return;
    session.close();
    try {
      // Keep the loaded history depth (backend caps at 100).
      const limit = Math.min(100, Math.max(MSG_PAGE_SIZE, get().messages.length));
      const messages = await api<Message[]>(
        `/conversations/${convId}/messages?limit=${limit}`,
      );
      if (get().activeId !== convId) return;
      // Reloaded history settles any block the dead run left spinning.
      set({
        messages: messages.map(settleLoadedMessage),
        runStatus: 'idle',
        msgHasMore: messages.length === limit,
      });
      // 断线期间列表可能已旧（重启后端时定时任务可能跑过）：一并重拉。
      void get().loadConversations();
    } catch {
      set({ runStatus: 'idle' });
    }
  };

  const probeAndReattach = (convId: number) => {
    window.setTimeout(() => {
      void (async () => {
        if (get().activeId !== convId || get().runStatus === 'idle') return;
        try {
          const run = await api<RunInfo | null>(`/conversations/${convId}/run`);
          if (get().activeId !== convId || get().runStatus === 'idle') return;
          if (run && (run.status === 'running' || run.status === 'waiting_user')) {
            // Same run handle continues: keep the streamed message and let the
            // seq filter fill only the events missed while disconnected.
            attach(convId, `/conversations/${convId}/stream`, 'GET', undefined, true);
          } else {
            await settle(convId);
          }
        } catch {
          // Backend not back yet (restart in progress): probe again.
          probeAndReattach(convId);
        }
      })();
    }, 1000);
  };

  const attach = (
    convId: number,
    url: string,
    method: 'GET' | 'POST',
    body?: unknown,
    keepSeq = false,
  ) => {
    if (!keepSeq) {
      // Every subscribe replays the run's FULL event buffer (from run_started).
      // Reset the assistant message so replay rebuilds it from scratch instead
      // of stacking duplicate cards/text onto DB-loaded blocks. status/error go
      // too: a stale error would flash until the first replayed event lands.
      set((s) => {
        const messages = [...s.messages];
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'assistant') {
            messages[i] = {
              ...messages[i],
              content: '',
              blocks_json: [],
              status: 'running',
              error: null,
            };
            break;
          }
        }
        return { messages };
      });
    }
    session.attach({
      convId,
      url,
      method,
      body,
      keepSeq,
      onEvent: (ev) => applyEvent(convId, ev),
      onError: (msg) => {
        // Browser-console trace: stream failures otherwise self-heal
        // silently, which makes this class of bug hard to diagnose.
        console.warn(`[chat] stream error (conv ${convId}):`, msg);
        // Connection dropped: the run may still be alive, or the server may
        // have restarted and lost it. Probe before reattaching to avoid an
        // endless 409 retry loop that locks the input forever.
        if (session.isCurrent(convId) && get().runStatus !== 'idle') {
          probeAndReattach(convId);
        }
      },
    });
  };

  /** Load history for the active conversation and attach if a run is live. */
  const loadAndAttach = async (id: number) => {
    try {
      const [messages, run] = await Promise.all([
        api<Message[]>(`/conversations/${id}/messages?limit=${MSG_PAGE_SIZE}`),
        api<RunInfo | null>(`/conversations/${id}/run`),
      ]);
      if (get().activeId !== id) return;
      set({
        messages: messages.map(settleLoadedMessage),
        loadingMessages: false,
        msgHasMore: messages.length === MSG_PAGE_SIZE,
      });
      if (run && (run.status === 'running' || run.status === 'waiting_user')) {
        set({ runStatus: run.status === 'waiting_user' ? 'waiting_user' : 'running' });
        const last = messages[messages.length - 1];
        if (!last || last.role !== 'assistant' || last.status !== 'running') {
          set((s) => ({
            messages: [
              ...s.messages,
              {
                id: run.message_id ?? -Date.now(),
                conversation_id: id,
                seq: (last?.seq ?? 0) + 1,
                role: 'assistant',
                content: '',
                blocks_json: [],
                status: 'running',
                usage_json: null,
                created_at: new Date().toISOString(),
              },
            ],
          }));
        }
        attach(id, `/conversations/${id}/stream`, 'GET');
      }
    } catch {
      set({ loadingMessages: false });
    }
  };

  return {
    conversations: [],
    convHasMore: false,
    convLoading: false,
    convQuery: '',
    activeId: null,
    messages: [],
    msgHasMore: false,
    loadingMoreMessages: false,
    models: [],
    runStatus: 'idle',
    loadingMessages: false,
    draftPermissionMode: 'ask',
    draftModelConfigId: null,
    draftWorkdir: '',

    loadConversations: async () => {
      if (get().convLoading) return;
      // Refresh keeps however many items were already loaded (backend caps at 100).
      const limit = Math.min(100, Math.max(CONV_PAGE_SIZE, get().conversations.length));
      const q = get().convQuery.trim();
      set({ convLoading: true });
      try {
        const conversations = await api<Conversation[]>(
          `/conversations?limit=${limit}&offset=0${q ? `&q=${encodeURIComponent(q)}` : ''}`,
        );
        set((s) => ({
          conversations: withActive(conversations, s.conversations, s.activeId),
          convHasMore: conversations.length === limit,
        }));
      } finally {
        set({ convLoading: false });
      }
    },

    loadMoreConversations: async () => {
      if (get().convLoading || !get().convHasMore) return;
      const q = get().convQuery.trim();
      set({ convLoading: true });
      try {
        const items = await api<Conversation[]>(
          `/conversations?limit=${CONV_PAGE_SIZE}&offset=${get().conversations.length}${
            q ? `&q=${encodeURIComponent(q)}` : ''
          }`,
        );
        set((s) => {
          // Offset can drift after create/delete: dedupe by id.
          const seen = new Set(s.conversations.map((c) => c.id));
          return {
            conversations: [...s.conversations, ...items.filter((c) => !seen.has(c.id))],
            convHasMore: items.length === CONV_PAGE_SIZE,
          };
        });
      } finally {
        set({ convLoading: false });
      }
    },

    searchConversations: async (query) => {
      // No equality short-circuit: a previous load may have failed or been
      // skipped, and Enter / clear must always be able to re-trigger it.
      set({ convQuery: query });
      await get().loadConversations();
    },

    loadModels: async () => {
      const models = await api<ModelConfig[]>('/model-configs?kind=chat');
      set({ models });
    },

    createConversation: async () => {
      const { models, draftModelConfigId, draftPermissionMode, draftWorkdir } = get();
      // Draft may reference a model deleted meanwhile: fall back to default.
      const picked =
        models.find((m) => m.id === draftModelConfigId) ?? models.find((m) => m.is_default);
      const conv = await api<Conversation>('/conversations', {
        method: 'POST',
        body: JSON.stringify({
          model_config_id: picked?.id ?? null,
          permission_mode: draftPermissionMode,
          workdir: draftWorkdir,
        }),
      });
      set((s) => ({ conversations: [conv, ...s.conversations] }));
      // The draft settings were consumed by this conversation; reset them so
      // the next new chat does not silently inherit "allow all" or a project
      // directory.
      set({ draftPermissionMode: 'ask', draftWorkdir: '' });
      await get().selectConversation(conv.id);
      return conv.id;
    },

    selectConversation: async (id) => {
      if (get().activeId === id) return true;
      session.close();
      set({
        activeId: id,
        messages: [],
        msgHasMore: false,
        runStatus: 'idle',
        loadingMessages: true,
      });
      // Title and workdir are needed before the messages load, and a deep
      // link may name a conversation outside the loaded list (paged out or
      // hidden by the sidebar search): fetch it and keep the list in sync.
      const conv =
        get().conversations.find((c) => c.id === id) ??
        (await api<Conversation>(`/conversations/${id}`).catch(() => null));
      if (get().activeId !== id) return false;
      if (conv === null) {
        // Deleted meanwhile (or never existed): land on a new chat instead
        // of an empty, headerless conversation.
        set({ activeId: null, messages: [], loadingMessages: false });
        return false;
      }
      set((s) => ({
        conversations: s.conversations.some((c) => c.id === conv.id)
          ? s.conversations.map((c) => (c.id === conv.id ? conv : c))
          : [conv, ...s.conversations],
      }));
      await loadAndAttach(id);
      return true;
    },

    loadMoreMessages: async () => {
      const { activeId, messages, msgHasMore, loadingMoreMessages, loadingMessages } = get();
      if (
        activeId === null ||
        !msgHasMore ||
        loadingMoreMessages ||
        loadingMessages ||
        messages.length === 0
      ) {
        return;
      }
      set({ loadingMoreMessages: true });
      try {
        const older = await api<Message[]>(
          `/conversations/${activeId}/messages?limit=${MSG_PAGE_SIZE}&before_seq=${messages[0].seq}`,
        );
        if (get().activeId !== activeId) return;
        set((s) => {
          const seen = new Set(s.messages.map((m) => m.id));
          return {
            messages: [
              ...older.filter((m) => !seen.has(m.id)).map(settleLoadedMessage),
              ...s.messages,
            ],
            msgHasMore: older.length === MSG_PAGE_SIZE,
          };
        });
      } finally {
        set({ loadingMoreMessages: false });
      }
    },

    checkBackendRun: async () => {
      // Idle watch: a scheduled task may have fired into the open conversation
      // without any frontend request; pick the run up and stream it live.
      const id = get().activeId;
      if (id === null || get().runStatus !== 'idle' || get().loadingMessages) return;
      let run: RunInfo | null = null;
      try {
        run = await api<RunInfo | null>(`/conversations/${id}/run`);
      } catch {
        return;
      }
      if (!run || (run.status !== 'running' && run.status !== 'waiting_user')) return;
      if (get().activeId !== id || get().runStatus !== 'idle') return;
      session.close();
      set({ messages: [], loadingMessages: true });
      await loadAndAttach(id);
    },

    deleteConversation: async (id) => {
      await api(`/conversations/${id}`, { method: 'DELETE' });
      if (get().activeId === id) {
        session.close();
        set({ activeId: null, messages: [], msgHasMore: false, runStatus: 'idle' });
      }
      set((s) => ({ conversations: s.conversations.filter((c) => c.id !== id) }));
      // Refill from the server so the list keeps its loaded depth: a shrunken
      // list may no longer overflow the sidebar, which disables scroll paging.
      void get().loadConversations();
    },

    patchConversation: async (patch) => {
      const id = get().activeId;
      if (!id) return;
      const conv = await api<Conversation>(`/conversations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      });
      set((s) => ({
        conversations: s.conversations.map((c) => (c.id === id ? conv : c)),
      }));
    },

    setDraftPermissionMode: (mode) => set({ draftPermissionMode: mode }),

    setDraftModelConfigId: (id) => set({ draftModelConfigId: id }),

    setDraftWorkdir: (workdir) => set({ draftWorkdir: workdir }),

    send: async (content, attachments = []) => {
      const text = content.trim();
      if (!text || get().runStatus !== 'idle') return;
      let id = get().activeId;
      if (id === null) {
        id = await get().createConversation();
        if (id === null) return;
      }
      const seq = (get().messages[get().messages.length - 1]?.seq ?? 0) + 1;
      const now = new Date().toISOString();
      const files = attachments.map(({ id: fid, name, mime, kind, size }) => ({
        id: fid,
        name,
        mime,
        kind,
        size,
      }));
      set((s) => ({
        runStatus: 'running',
        messages: [
          ...s.messages,
          {
            id: -Date.now(),
            conversation_id: id!,
            seq,
            role: 'user',
            content: text,
            blocks_json: files.length
              ? [{ id: 'att', type: 'attachments', files }]
              : null,
            status: 'done',
            usage_json: null,
            created_at: now,
          },
          {
            id: -Date.now() - 1,
            conversation_id: id!,
            seq: seq + 1,
            role: 'assistant',
            content: '',
            blocks_json: [],
            status: 'running',
            usage_json: null,
            created_at: now,
          },
        ],
      }));
      attach(id, `/conversations/${id}/chat`, 'POST', {
        content: text,
        attachments: files,
      });
    },

    stop: async () => {
      const id = get().activeId;
      if (!id) return;
      try {
        await api(`/conversations/${id}/stop`, { method: 'POST' });
      } catch (err) {
        // No active run server-side (restart / already finished): settle locally
        // instead of leaving the UI stuck in running state.
        if (err instanceof ApiError && err.status === 409) {
          await settle(id);
          return;
        }
        throw err;
      }
    },

    resumeInterrupt: async (interruptId, decision, extra) => {
      const id = get().activeId;
      if (!id) return;
      // A click while the run is already executing means a previous resume
      // is in flight (its agent rebuild delays the response): re-sending would
      // abort the live request and only earn a 409. Realign with the server
      // instead -- the card may already be resolved by the in-flight resume.
      if (get().runStatus === 'running') {
        probeAndReattach(id);
        return;
      }
      set({ runStatus: 'running' });
      // A live pause resumes the same run handle (event seq continues), so the
      // message stays in place and replay only fills the gap.
      attach(
        id,
        `/conversations/${id}/resume`,
        'POST',
        {
          interrupt_id: interruptId,
          decision,
          answer: extra?.answer ?? null,
          edited_args: extra?.edited_args ?? null,
          edit_index: extra?.edit_index ?? 0,
        },
        true,
      );
    },

    newChat: () => {
      session.close();
      // A fresh chat must follow the global security policy again, not a
      // permission mode picked for some earlier new-chat draft.
      set({
        activeId: null,
        messages: [],
        msgHasMore: false,
        runStatus: 'idle',
        draftPermissionMode: 'ask',
        draftWorkdir: '',
      });
    },
  };
});
