import {
  BarChartOutlined,
  CodeOutlined,
  FileTextOutlined,
  FolderOpenOutlined,
  LoadingOutlined,
  LockOutlined,
  PaperClipOutlined,
  ProjectOutlined,
  UnlockOutlined,
} from '@ant-design/icons';
import {
  Attachments,
  Bubble,
  Prompts,
  Sender,
  Welcome,
  type BubbleItemType,
  type PromptsItemType,
} from '@ant-design/x';
import type { BubbleListRef, RoleType } from '@ant-design/x/es/bubble/interface';
import type { SenderRef } from '@ant-design/x/es/sender';
import { Alert, Avatar, Button, Drawer, Flex, Select, Spin, Tag, Tooltip, Upload, message } from 'antd';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import BlocksRenderer, { GeneratedFilesRow, generatedFilesOf } from '../../components/chat/BlocksRenderer';
import { FilePreviewContext } from '../../components/chat/FileLink';
import FilePanel from '../../components/chat/FilePanel';
import FilePreviewDrawer, { type PreviewFile } from '../../components/chat/FilePreviewDrawer';
import WorkdirPicker from '../../components/chat/WorkdirPicker';
import { api } from '../../api/client';
import type { Message, PermissionMode, UploadedFile } from '../../api/types';
import { useChat } from '../../stores/chat';
import logo from '../../../logo.png';

// accept 同时声明 MIME 与扩展名：Linux 的 GTK/portal 文件选择器对纯扩展名
// 过滤不稳定（text/markdown 等 MIME 反查失败时 .txt/.md 会被滤掉）。
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,.png,.jpg,.jpeg,.webp,.gif';
const DOC_ACCEPT = 'application/pdf,text/plain,text/markdown,.pdf,.txt,.md,.docx';

// Below this width the inline file panel would squeeze the chat column,
// so it moves into a Drawer opened from the chat header.
const NARROW_QUERY = '(max-width: 1100px)';

// 空会话欢迎页的快捷提示，点击即填入输入框。
const PROMPTS: PromptsItemType[] = [
  {
    key: 'code',
    icon: <CodeOutlined />,
    label: '帮我开发一个页面',
    description: '从小工具到完整 Web 应用',
  },
  {
    key: 'doc',
    icon: <FileTextOutlined />,
    label: '分析一份文档',
    description: '上传 PDF / Word，提炼要点与结论',
  },
  {
    key: 'data',
    icon: <BarChartOutlined />,
    label: '处理一份数据',
    description: '清洗、分析并生成图表',
  },
  {
    key: 'plan',
    icon: <ProjectOutlined />,
    label: '规划一个任务',
    description: '拆解步骤并逐步执行',
  },
];

/** 发送前的待发附件：thumbUrl 是本地 objectURL，仅用于输入区预览。 */
type PendingAttachment = UploadedFile & { thumbUrl?: string };

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatches(e.matches);
    setMatches(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

// 气泡内容靠 memo 挡住流式 delta 引发的整列重渲染（Markdown 重解析很贵）。
const UserBubble = memo(function UserBubble({ msg }: { msg: Message }) {
  const files = (msg.blocks_json ?? [])
    .filter((b) => b.type === 'attachments')
    .flatMap((b) => (b.type === 'attachments' ? b.files : []));
  return (
    <>
      {files.length > 0 && (
        <Attachments
          className="msg-attachments"
          items={files.map((f) => ({ uid: f.id, name: f.name, size: f.size }))}
        />
      )}
      {msg.content}
    </>
  );
});

const AssistantBubble = memo(function AssistantBubble({ msg }: { msg: Message }) {
  const blocks = msg.blocks_json ?? [];
  // 流式中只有最后一条消息的 status 是 running，无需从列表层传 live 标记。
  const live = msg.status === 'running';
  // 步数上限中止的回答由超限卡片（继续 / 取消）呈现。
  const hasLimitCard = blocks.some(
    (b) => b.type === 'interrupt' && b.kind === 'recursion_limit',
  );
  // Stable identity so memoized block cards survive live-message re-renders.
  const source = useMemo(
    () => ({ conversationId: msg.conversation_id, messageId: msg.id }),
    [msg.conversation_id, msg.id],
  );
  // 本轮回答产出/修改的文件汇总（工具卡片里也有按步骤的 chip）。
  const generatedFiles = useMemo(() => generatedFilesOf(blocks), [msg.blocks_json]);
  return (
    <>
      <BlocksRenderer blocks={blocks} live={live} source={source} />
      <GeneratedFilesRow files={generatedFiles} />
      {live && blocks.length === 0 && (
        <span style={{ color: '#9ca3af', fontSize: 13 }}>
          <LoadingOutlined spin /> 正在思考…
        </span>
      )}
      {msg.status === 'done' && blocks.length === 0 && (
        <Alert
          type="warning"
          showIcon
          message="模型未返回任何内容，可能触发了内容安全过滤。请调整提问方式后重试。"
          style={{ margin: '6px 0' }}
        />
      )}
      {msg.status === 'error' && !hasLimitCard && (
        <div style={{ color: '#ef4444', fontSize: 13, marginTop: 6 }}>
          回答出错：{msg.error ?? '未知错误'}
        </div>
      )}
      <div className="msg-meta">
        {live && (
          <span>
            <LoadingOutlined spin /> 生成中
          </span>
        )}
        {msg.status === 'stopped' && <Tag>已停止</Tag>}
        {msg.status === 'done' && msg.usage_json && (
          <span>tokens: {msg.usage_json.total_tokens}</span>
        )}
      </div>
    </>
  );
});

// 模块级常量：引用稳定，Bubble.List 的逐项 memo 才能跳过未变化的消息。
// autoScroll 关闭（内置贴底容差仅 1px 且首屏不落底），滚动由本页逻辑控制。
const BUBBLE_ROLES: RoleType = {
  user: {
    placement: 'end',
    variant: 'filled',
    shape: 'round',
    classNames: { content: 'msg-user-bubble' },
    contentRender: (msg: Message) => <UserBubble msg={msg} />,
  },
  assistant: {
    placement: 'start',
    variant: 'borderless',
    avatar: <Avatar src={logo} shape="square" size={32} />,
    classNames: { content: 'msg-body' },
    contentRender: (msg: Message) => <AssistantBubble msg={msg} />,
  },
};

/** 2.x Bubble.List 的滚动宿主是内层 scroll-box。scrollBoxNativeElement 依赖
 *  组件内部 state（ref 回调里 setState），挂载首帧的 layoutEffect 中还是
 *  undefined；首帧回退到从当帧就绪的外层 DOM 查询，保证首屏贴底与自动补页不落空。 */
function scrollBoxOf(list: BubbleListRef | null): HTMLElement | null {
  const inner = list?.scrollBoxNativeElement;
  if (inner) return inner;
  return list?.nativeElement.querySelector<HTMLElement>('.ant-bubble-list-scroll-box') ?? null;
}

export default function ChatPage() {
  const {
    conversations,
    activeId,
    messages,
    models,
    runStatus,
    loadingMessages,
    msgHasMore,
    loadingMoreMessages,
    loadMoreMessages,
    draftPermissionMode,
    draftModelConfigId,
    draftWorkdir,
    loadModels,
    patchConversation,
    setDraftPermissionMode,
    setDraftModelConfigId,
    setDraftWorkdir,
    selectConversation,
    send,
    stop,
    checkBackendRun,
  } = useChat();

  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  // 卸载清理时读取最新附件，释放未发送的预览 objectURL。
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [uploadingCount, setUploadingCount] = useState(0);
  const [filesOpen, setFilesOpen] = useState(false);
  const [previewFile, setPreviewFile] = useState<PreviewFile | null>(null);
  const narrow = useMediaQuery(NARROW_QUERY);
  const listRef = useRef<BubbleListRef>(null);
  const senderRef = useRef<SenderRef>(null);
  // Stick-to-bottom: follow streaming output only while the user stays near
  // the bottom; scrolling up to read history must not be yanked back down.
  const stickToBottomRef = useRef(true);
  // Distance-from-bottom captured before prepending an older page; restoring
  // it after render keeps the viewport parked on the same messages.
  const prependAnchorRef = useRef<number | null>(null);
  const busy = runStatus !== 'idle';
  const active = conversations.find((c) => c.id === activeId);
  const defaultModel = models.find((m) => m.is_default);
  const currentModelId = active?.model_config_id ?? draftModelConfigId ?? defaultModel?.id;
  const currentModel = models.find((m) => m.id === currentModelId);
  // null = 该配置未声明输入类型，按文本+图片处理。
  const supportsImage = (currentModel?.input_modalities ?? ['text', 'image']).includes('image');
  const permissionMode: PermissionMode = active?.permission_mode ?? draftPermissionMode;
  // Fixed at creation: an existing conversation always shows its own value,
  // never a draft left over from a previous new chat.
  const workdir = active?.workdir ?? draftWorkdir;

  const [searchParams, setSearchParams] = useSearchParams();

  // content 直接引用 store 的 Message 对象：未变化的消息浅比较相等，
  // Bubble.List 的逐项 memo 才不会在流式 delta 时重渲染整列。
  const items = useMemo<BubbleItemType[]>(
    () => messages.map((m) => ({ key: m.id, role: m.role, content: m })),
    [messages],
  );

  useEffect(() => {
    void loadModels();
  }, [loadModels]);

  // /chat?conv=<id> → active conversation: covers refresh, shared links and
  // browser history. An unknown id falls back to a new chat (selectConversation
  // resets on 404; the sync effect below then drops the param).
  const convParam = searchParams.get('conv');
  useEffect(() => {
    if (convParam === null) return;
    const id = Number(convParam);
    if (Number.isInteger(id) && id > 0) {
      // Live store read: on a fresh mount the restore below has already
      // switched the store, but this render's closure still holds the old id.
      if (useChat.getState().activeId !== id) void selectConversation(id);
    } else {
      setSearchParams({}, { replace: true });
    }
  }, [convParam, selectConversation, setSearchParams]);

  // Active conversation → /chat?conv=<id>, so the address bar always names the
  // open conversation. Live store read for the same reason as above: the two
  // effects run within one commit, closures lag behind the store.
  useEffect(() => {
    const current = searchParams.get('conv');
    const active = useChat.getState().activeId;
    const next = active === null ? null : String(active);
    if (current === next) return;
    setSearchParams(next === null ? {} : { conv: next }, { replace: true });
  }, [activeId, searchParams, setSearchParams]);

  // Scheduled tasks fire server-side: while this conversation sits idle,
  // poll for a backend-triggered run so it streams in without a refresh.
  useEffect(() => {
    if (activeId === null) return;
    const timer = window.setInterval(() => void checkBackendRun(), 15000);
    return () => window.clearInterval(timer);
  }, [activeId, checkBackendRun]);

  useEffect(() => {
    stickToBottomRef.current = true;
    prependAnchorRef.current = null;
  }, [activeId]);

  useEffect(
    () => () => {
      attachmentsRef.current.forEach((f) => f.thumbUrl && URL.revokeObjectURL(f.thumbUrl));
    },
    [],
  );

  // 模型切到不支持图片输入后附件入口整体关闭：清掉草稿里已不可发送的
  // 待发附件（后端对这类附件同样会拦截），并提示用户原因。
  useEffect(() => {
    if (supportsImage || attachmentsRef.current.length === 0) return;
    attachmentsRef.current.forEach((f) => f.thumbUrl && URL.revokeObjectURL(f.thumbUrl));
    setAttachments([]);
    message.warning('已切换到不支持图片输入的模型，待发送附件已移除');
  }, [supportsImage]);

  // 贴底跟随 / 补页锚点恢复：仅在需要时读写滚动，用户上滚阅读时零开销
  //（读 scrollHeight 会强制 layout，大 DOM 上不便宜）。
  useLayoutEffect(() => {
    if (prependAnchorRef.current === null && !stickToBottomRef.current) return;
    const el = scrollBoxOf(listRef.current);
    if (!el) return;
    if (prependAnchorRef.current !== null) {
      el.scrollTop = el.scrollHeight - prependAnchorRef.current;
      prependAnchorRef.current = null;
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  // A page too short to overflow has no scrollbar to trigger top-paging:
  // keep fetching older pages until it fills the viewport or history ends.
  // 只在消息条数/加载态变化时检查：流式文本增长只会把页面撑高，
  // 不可能触发“页面太短需要补页”，不随 delta/flush 跑。
  useLayoutEffect(() => {
    const el = scrollBoxOf(listRef.current);
    if (!el) return;
    const s = useChat.getState();
    if (
      s.messages.length > 0 &&
      !s.loadingMessages &&
      s.msgHasMore &&
      !s.loadingMoreMessages &&
      el.scrollHeight <= el.clientHeight + 1
    ) {
      prependAnchorRef.current = el.scrollHeight - el.scrollTop;
      void s.loadMoreMessages().catch(() => {
        prependAnchorRef.current = null;
      });
    }
  }, [messages.length, loadingMessages]);

  // 输入区附件增减会改变其高度，贴底状态下保持最新消息可见。
  useLayoutEffect(() => {
    const el = scrollBoxOf(listRef.current);
    if (el && stickToBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [attachments.length, uploadingCount]);

  const onMessagesScroll = () => {
    const el = scrollBoxOf(listRef.current);
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (
      el.scrollTop < 40 &&
      msgHasMore &&
      !loadingMoreMessages &&
      prependAnchorRef.current === null
    ) {
      prependAnchorRef.current = el.scrollHeight - el.scrollTop;
      void loadMoreMessages().catch(() => {
        prependAnchorRef.current = null;
      });
    }
  };

  // 窄屏下文件列表本身在抽屉里，预览时先收起它避免双层抽屉叠加。
  // 引用稳定：正文里每个文件链接都订阅这个 context，避免输入时整列重渲染。
  const openPreview = useCallback(
    (file: PreviewFile) => {
      setPreviewFile(file);
      if (narrow) setFilesOpen(false);
    },
    [narrow],
  );

  const handleSend = async (text: string) => {
    if (!text.trim() || busy) return;
    if (uploadingCount > 0) {
      message.warning('文件上传中，请稍候');
      return;
    }
    setInput('');
    stickToBottomRef.current = true;
    const pending = attachments;
    setAttachments([]);
    // 预览缩略图随附件离开输入区，立即释放 objectURL。
    pending.forEach((f) => f.thumbUrl && URL.revokeObjectURL(f.thumbUrl));
    try {
      await send(text, pending);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '发送失败');
    }
  };

  const uploadFile = async (file: File) => {
    // 未勾选「图像」输入类型的模型：附件上传入口整体关闭（文档也走同一入口）。
    if (!supportsImage) {
      message.warning('当前模型不支持图片输入，附件上传已关闭');
      return;
    }
    setUploadingCount((n) => n + 1);
    try {
      const form = new FormData();
      form.append('file', file);
      const uploaded = await api<UploadedFile>('/uploads', {
        method: 'POST',
        body: form,
      });
      // 本地缩略图仅用于发送前预览；消息里的附件只保留文件卡片。
      const thumbUrl = uploaded.kind === 'image' ? URL.createObjectURL(file) : undefined;
      setAttachments((prev) => [...prev, thumbUrl ? { ...uploaded, thumbUrl } : uploaded]);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '上传失败');
    } finally {
      setUploadingCount((n) => n - 1);
    }
  };

  const handleSwitchModel = async (modelId: number) => {
    // No conversation yet: remember the pick for createConversation.
    if (!active) {
      setDraftModelConfigId(modelId);
      return;
    }
    try {
      await patchConversation({ model_config_id: modelId });
      message.success('已切换模型，下一轮回答生效');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '切换失败');
    }
  };

  const handleSwitchMode = async (mode: PermissionMode) => {
    if (!active) {
      setDraftPermissionMode(mode);
      return;
    }
    try {
      await patchConversation({ permission_mode: mode });
      message.success(
        mode === 'allow_all' ? '已允许所有权限，敏感操作将自动执行' : '已切换为按安全设置'
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '切换失败');
    }
  };

  return (
    <FilePreviewContext.Provider value={openPreview}>
      <div className="chat-page">
        {!narrow && <FilePanel onPreview={openPreview} />}
        <div className="chat-main">
          <div className="chat-header">
            <Tooltip title={active?.title ?? '新对话'} mouseEnterDelay={0.5}>
              <span className="chat-header-title">{active?.title ?? '新对话'}</span>
            </Tooltip>
            <Flex align="center" gap={10}>
              {runStatus === 'running' && <Tag color="processing">回答中</Tag>}
              {runStatus === 'waiting_user' && <Tag color="warning">等待你的处理</Tag>}
              {narrow && (
                <Tooltip title="文件空间">
                  <Button
                    type="text"
                    icon={<FolderOpenOutlined />}
                    onClick={() => setFilesOpen(true)}
                  />
                </Tooltip>
              )}
              <Tooltip title={busy ? '回答进行中，不能切换模型' : '切换本会话使用的大模型'}>
                <Select
                  style={{ width: 200 }}
                  placeholder="选择模型"
                  value={currentModelId}
                  disabled={busy || models.length === 0}
                  onChange={handleSwitchModel}
                  options={models.map((m) => ({
                    value: m.id,
                    label: m.is_default ? `${m.name}（默认）` : m.name,
                  }))}
                  notFoundContent="请先在设置中添加模型"
                />
              </Tooltip>
            </Flex>
          </div>

          {loadingMessages ? (
            <div className="chat-empty">
              <Spin />
            </div>
          ) : !activeId || messages.length === 0 ? (
            <div className="chat-empty">
              <Welcome
                variant="borderless"
                icon={<Avatar src={logo} shape="square" size={52} />}
                title="有什么可以帮你？"
                description="支持任务规划 · 工具调用 · 文档、数据处理 · 代码开发"
              />
              <Prompts
                items={PROMPTS}
                wrap
                style={{ marginTop: 24, maxWidth: 720 }}
                onItemClick={({ data }) => {
                  setInput(String(data.label));
                  senderRef.current?.focus();
                }}
              />
              {models.length === 0 && (
                <Tag color="warning" style={{ marginTop: 16 }}>
                  尚未配置对话模型，请先到「设置」页添加
                </Tag>
              )}
            </div>
          ) : (
            <div className="chat-messages-wrap">
              {loadingMoreMessages && (
                <div className="chat-loading-more">
                  <Spin size="small" />
                </div>
              )}
              <Bubble.List
                ref={listRef}
                className="chat-messages"
                autoScroll={false}
                items={items}
                role={BUBBLE_ROLES}
                onScroll={onMessagesScroll}
              />
            </div>
          )}

          <div className="chat-input">
            {attachments.length > 0 && (
              <Attachments
                className="chat-attach-preview"
                accept={`${IMAGE_ACCEPT},${DOC_ACCEPT}`}
                // 卡片列表末尾的「+」是继续添加入口，与回形针同一条上传链路。
                beforeUpload={(file) => {
                  void uploadFile(file as File);
                  return false;
                }}
                items={attachments.map((f) => ({
                  uid: f.id,
                  name: f.name,
                  size: f.size,
                  thumbUrl: f.thumbUrl,
                }))}
                onRemove={(item) => {
                  setAttachments((prev) => {
                    const target = prev.find((f) => f.id === item.uid);
                    if (target?.thumbUrl) URL.revokeObjectURL(target.thumbUrl);
                    return prev.filter((f) => f.id !== item.uid);
                  });
                }}
              />
            )}
            {uploadingCount > 0 && (
              <Tag
                icon={<LoadingOutlined spin />}
                style={{ marginInlineEnd: 0, marginBottom: 8 }}
              >
                上传中…
              </Tag>
            )}
            <Sender
              ref={senderRef}
              value={input}
              onChange={setInput}
              onSubmit={handleSend}
              loading={busy}
              onCancel={() =>
                void stop().catch((err) =>
                  message.error(err instanceof Error ? err.message : '停止失败'),
                )
              }
              onPasteFile={(files) => {
                if (!supportsImage) {
                  message.warning('当前模型不支持图片输入，附件上传已关闭');
                  return;
                }
                // 一次粘贴可能带多个文件，逐个走同一上传链路。
                Array.from(files).forEach((file) => void uploadFile(file));
              }}
              placeholder={
                runStatus === 'waiting_user'
                  ? '请先在上方回复问题、审批操作或确认是否继续'
                  : '输入消息，Enter 发送，Shift+Enter 换行，可粘贴文件'
              }
              autoSize={{ minRows: 3, maxRows: 10 }}
              // antd-x hands the default action buttons to the footer render
              // function; suffix={false} keeps them out of the content row, so
              // the chips and the send button share one bar like antd-x's demos.
              suffix={false}
              footer={(actions) => (
                <Flex align="center" gap={6} wrap className="chat-sender-footer">
                  <Upload
                    accept={`${IMAGE_ACCEPT},${DOC_ACCEPT}`}
                    multiple
                    showUploadList={false}
                    beforeUpload={(file) => {
                      void uploadFile(file as File);
                      return false;
                    }}
                    disabled={busy || !supportsImage}
                  >
                    {/* 禁用态按钮不触发鼠标事件，Tooltip 需要一层 span 才能浮出。 */}
                    <Tooltip
                      title={
                        supportsImage
                          ? '上传图片或文档（png/jpg/webp/gif/pdf/txt/md/docx）'
                          : '当前模型不支持图片输入，附件上传已关闭'
                      }
                    >
                      <span>
                        <Button
                          type="text"
                          icon={<PaperClipOutlined />}
                          disabled={busy || !supportsImage}
                          className="attach-btn"
                        />
                      </span>
                    </Tooltip>
                  </Upload>
                  {/* Always on display as the chip's own label; pickable only
                      for a new chat, locked once the conversation exists. */}
                  <WorkdirPicker
                    value={workdir}
                    disabled={activeId !== null}
                    onChange={setDraftWorkdir}
                  />
                  {/* Mode hint lives inside the dropdown footer: a wrapping Tooltip
                      would fight with the dropdown popup and break selection. */}
                  <Select<PermissionMode>
                    className="mode-select"
                    popupMatchSelectWidth={false}
                    value={permissionMode}
                    disabled={busy}
                    onChange={(mode) => void handleSwitchMode(mode)}
                    popupRender={(menu) => (
                      <>
                        {menu}
                        <div
                          style={{
                            borderTop: '1px solid #f3f4f6',
                            padding: '6px 12px',
                            fontSize: 12,
                            color: '#9ca3af',
                            maxWidth: 260,
                          }}
                        >
                          {permissionMode === 'allow_all'
                            ? '跳过所有审批自动执行（上传/技能目录仍只读）'
                            : '是否审批由「设置 → 安全设置」中的策略决定'}
                        </div>
                      </>
                    )}
                    options={[
                      {
                        value: 'ask',
                        label: (
                          <span>
                            <LockOutlined style={{ marginRight: 5 }} />
                            按安全设置
                          </span>
                        ),
                      },
                      {
                        value: 'allow_all',
                        label: (
                          <span>
                            <UnlockOutlined style={{ marginRight: 5 }} />
                            允许所有权限
                          </span>
                        ),
                      },
                    ]}
                  />
                  <span className="chat-sender-actions">{actions}</span>
                </Flex>
              )}
            />
          </div>
        </div>
        {narrow && (
          <Drawer
            rootClassName="file-panel-drawer"
            placement="right"
            width={340}
            open={filesOpen}
            onClose={() => setFilesOpen(false)}
            closable={false}
            styles={{ body: { padding: 0 } }}
          >
            <FilePanel onPreview={openPreview} />
          </Drawer>
        )}
        <FilePreviewDrawer file={previewFile} onClose={() => setPreviewFile(null)} />
      </div>
    </FilePreviewContext.Provider>
  );
}
