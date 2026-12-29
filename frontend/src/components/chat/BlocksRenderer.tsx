import {
  BulbOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  EditOutlined,
  LoadingOutlined,
  QuestionCircleOutlined,
  SafetyOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Think, ThoughtChain, type ThoughtChainItemType } from '@ant-design/x';
import { Alert, Button, Flex, Input, Modal, Spin, Tag, message } from 'antd';
import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../../api/client';
import type { Block, BlockStatus, GeneratedFile } from '../../api/types';
import { useChat } from '../../stores/chat';
import { FileLink } from './FileLink';
import Markdown from './Markdown';

/** Where a block lives, for lazily fetching its full (unslimmed) content. */
interface BlockSource {
  conversationId: number;
  messageId: number;
}

function fullBlockUrl(blockId: string, { conversationId, messageId }: BlockSource) {
  return `/conversations/${conversationId}/messages/${messageId}/blocks/${blockId}`;
}

/** Block 执行状态 → ThoughtChain 节点状态。 */
const CHAIN_STATUS: Record<BlockStatus, NonNullable<ThoughtChainItemType['status']>> = {
  running: 'loading',
  ok: 'success',
  error: 'error',
  stopped: 'abort',
};

/** 工具名 → 聊天界面展示名：仅改展示，不影响后端真实工具名与参数。 */
const TOOL_DISPLAY_NAME: Record<string, string> = { execute: 'shell' };
const toolDisplayName = (name: string) => TOOL_DISPLAY_NAME[name] ?? name;

/** 一次工具调用产出的文件：胶囊 chip，点击走文件空间的预览抽屉。 */
const FileChips = memo(function FileChips({ files }: { files: GeneratedFile[] }) {
  return (
    <span className="block-file-chips">
      {files.map((f) => (
        <FileLink key={`${f.root}:${f.path}`} file={f} chip />
      ))}
    </span>
  );
});

/** 消息级汇总：本轮回答里所有工具（含子智能体内部）产出/修改的文件，
 *  按 root:path 去重后平铺在正文下方，不用展开过程折叠就能看到产物。 */
export function generatedFilesOf(blocks: Block[]): GeneratedFile[] {
  const seen = new Set<string>();
  const out: GeneratedFile[] = [];
  for (const b of blocks) {
    if (b.type !== 'tool' || !b.files) continue;
    for (const f of b.files) {
      const key = `${f.root}:${f.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(f);
    }
  }
  return out;
}

export const GeneratedFilesRow = memo(function GeneratedFilesRow({
  files,
}: {
  files: GeneratedFile[];
}) {
  if (files.length === 0) return null;
  return (
    <div className="msg-generated-files">
      <span className="msg-generated-files-label">生成/修改的文件</span>
      <FileChips files={files} />
    </div>
  );
});

/** 思考节点内容：挂载（展开）时才补齐被截断的思考文本。
 *  memo：流式 flush 只改变尾部 block 的引用，历史节点跳过重渲染。 */
const ReasoningContent = memo(function ReasoningContent({
  block,
  live,
  source,
}: {
  block: Extract<Block, { type: 'reasoning' }>;
  live: boolean;
  source: BlockSource;
}) {
  const textRef = useRef<HTMLDivElement>(null);
  // History payloads cap reasoning text; mounting fetches the full block once.
  const [fullText, setFullText] = useState<string | null>(null);
  const text = fullText ?? block.text;
  // 流式期间滚动条始终贴底，展示最新思考内容。
  useEffect(() => {
    const el = textRef.current;
    if (el && live) el.scrollTop = el.scrollHeight;
  }, [text, live]);

  useEffect(() => {
    if (!block.text_truncated) return;
    let cancelled = false;
    api<Block>(fullBlockUrl(block.id, source))
      .then((b) => {
        if (!cancelled && b.type === 'reasoning') setFullText(b.text);
      })
      .catch(() => {
        if (!cancelled) message.error('加载完整思考内容失败');
      });
    return () => {
      cancelled = true;
    };
  }, [block.id, block.text_truncated, source]);

  return (
    <div className="block-reasoning-text" ref={textRef}>
      {text || '…'}
    </div>
  );
});

/** Mounted only when the node expands: stringify args lazily and fetch the
 * full block when the history payload dropped oversized arguments.
 * memo keeps the JSON.stringify of large args/results off every flush. */
const ToolDetail = memo(function ToolDetail({
  block,
  source,
}: {
  block: Extract<Block, { type: 'tool' }>;
  source: BlockSource;
}) {
  const [fullArgs, setFullArgs] = useState<Record<string, unknown> | null>(null);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!block.args_truncated) return;
    let cancelled = false;
    setLoading(true);
    api<Block>(fullBlockUrl(block.id, source))
      .then((b) => {
        if (!cancelled && b.type === 'tool') setFullArgs(b.args);
      })
      .catch(() => {
        if (!cancelled) message.error('加载完整工具参数失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [block.id, block.args_truncated, source]);
  return (
    <div className="block-tool-detail">
      <div style={{ color: '#9ca3af' }}>参数</div>
      {loading ? (
        <Spin size="small" />
      ) : (
        <pre>{JSON.stringify(fullArgs ?? block.args, null, 2)}</pre>
      )}
      {block.result !== undefined && (
        <>
          <div style={{ color: '#9ca3af', marginTop: 8 }}>
            结果{block.result_truncated ? '（已截断）' : ''}
          </div>
          <pre>{block.result || '(空)'}</pre>
        </>
      )}
    </div>
  );
});

/** 任务规划清单：作为 ThoughtChain 节点内容常显，图标反映各 todo 进度。 */
const PlanList = memo(function PlanList({
  block,
  live,
}: {
  block: Extract<Block, { type: 'plan' }>;
  live: boolean;
}) {
  return (
    <div className="block-plan-list">
      {block.todos.map((todo, i) => (
        <div
          key={i}
          className={`block-plan-item${todo.status === 'completed' ? ' completed' : ''}`}
        >
          {todo.status === 'completed' ? (
            <CheckCircleFilled style={{ color: '#10b981', marginTop: 3 }} />
          ) : todo.status === 'in_progress' && live ? (
            <LoadingOutlined style={{ color: '#4f46e5', marginTop: 3 }} spin />
          ) : (
            <ClockCircleOutlined style={{ color: '#d1d5db', marginTop: 3 }} />
          )}
          <span>{todo.content}</span>
        </div>
      ))}
    </div>
  );
});

const InterruptCard = memo(function InterruptCard({
  block,
}: {
  block: Extract<Block, { type: 'interrupt' }>;
}) {
  const resumeInterrupt = useChat((s) => s.resumeInterrupt);
  const isQuestion = block.kind === 'user_input';
  // Step-budget pause: continue / cancel instead of answer / approve.
  const isRecursion = block.kind === 'recursion_limit';
  // Structured questions (one input each); old blocks fall back to the prompt text.
  const questions = isQuestion
    ? block.questions?.length
      ? block.questions
      : [block.prompt ?? '']
    : [];
  const [answers, setAnswers] = useState<string[]>(() => questions.map(() => ''));
  const [editOpen, setEditOpen] = useState(false);
  // 批量审批时「修改参数」只作用于点中的那条请求，后端按 edit_index 替换。
  const [editIndex, setEditIndex] = useState(0);
  const [editJson, setEditJson] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // The resume request resolves long before its SSE response lands (the
  // backend rebuilds the agent first). Keep the button loading until the
  // card is actually resolved by interrupt_resolved (or settled) -- clearing
  // it on return leaves a zero-feedback window where a second click aborts
  // the live resume and only earns a 409.
  useEffect(() => {
    if (block.resolved) setSubmitting(false);
  }, [block.resolved]);

  const act = async (
    decision: 'approve' | 'reject' | 'edit' | 'answer',
    extra?: { answer?: string; edited_args?: Record<string, unknown>; edit_index?: number },
  ) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await resumeInterrupt(block.interrupt_id, decision, extra);
    } catch (err) {
      setSubmitting(false);
      message.error(err instanceof Error ? err.message : '提交失败');
    }
  };

  const decisionLabel: Record<string, string> = {
    approve: isRecursion ? '已继续' : '已批准',
    reject: isRecursion ? '已取消' : '已拒绝',
    edit: '已修改参数',
    answer: '已回答',
    cancelled: '已取消',
    aborted: '已中止',
    expired: '已失效（服务重启）',
  };

  // 问题清单：待回答时每题下挂一个输入框，已处理时只回显问题文本。
  const questionList = (
    <>
      {questions.map((q, i) => (
        <div key={i} className="interrupt-question">
          <div className="interrupt-question-text">
            {questions.length > 1 && <span className="interrupt-q-index">{i + 1}</span>}
            <span>{q}</span>
          </div>
          {!block.resolved && (
            <Input.TextArea
              value={answers[i] ?? ''}
              onChange={(e) =>
                setAnswers((prev) =>
                  questions.map((_, j) => (j === i ? e.target.value : (prev[j] ?? ''))),
                )
              }
              placeholder="输入你的回答…"
              autoSize={{ minRows: 1, maxRows: 4 }}
            />
          )}
        </div>
      ))}
    </>
  );

  return (
    // 提问用 info（主题 colorInfo 即品牌靛蓝），审批 / 步数上限用 warning
    // （琥珀警示，都需要用户做决定），语义一眼可辨；底色/边框色全部取自主题
    // token。三种卡片共用同一套行布局：文本行（多条带序号胶囊）+ 下方白色
    // 区块（输入框 / 参数块 / 数据胶囊）+ 右对齐操作。图标内联进标题行，
    // 让图标、标题与下方正文共用同一左缘（Alert 自带图标列会缩进正文）。
    <Alert
      className={`block-interrupt${block.resolved ? ' resolved' : ''}`}
      type={isQuestion ? 'info' : 'warning'}
      message={
        <span className="interrupt-title">
          {isRecursion ? (
            <ThunderboltOutlined />
          ) : isQuestion ? (
            <QuestionCircleOutlined />
          ) : (
            <SafetyOutlined />
          )}
          {isRecursion
            ? '工具调用次数已达上限'
            : isQuestion
              ? '助手向你提问'
              : '操作审批'}
        </span>
      }
      action={
        block.resolved ? (
          <Tag
            color={
              block.decision === 'reject' && !isRecursion
                ? 'red'
                : block.decision === 'expired' ||
                    block.decision === 'cancelled' ||
                    block.decision === 'aborted'
                  ? 'default'
                  : 'green'
            }
            style={{ marginInlineEnd: 0 }}
          >
            {decisionLabel[block.decision ?? ''] ?? block.decision}
          </Tag>
        ) : undefined
      }
      description={
        isRecursion ? (
          <>
            <div className="interrupt-question">
              <div className="interrupt-question-text">
                <span>
                  {block.resolved
                    ? '本轮回答的执行步数达到单次运行上限。'
                    : '本轮回答的执行步数已达单次运行上限，助手已暂停。继续将从当前进度接着处理；取消则结束本次回答，已生成的内容会保留。'}
                </span>
              </div>
              <div className="interrupt-stats">
                <div className="interrupt-stat">
                  <span className="interrupt-stat-value">{block.limit ?? '—'}</span>
                  <span className="interrupt-stat-label">步数上限</span>
                </div>
                <div className="interrupt-stat">
                  <span className="interrupt-stat-value">{block.tool_calls ?? 0}</span>
                  <span className="interrupt-stat-label">工具调用</span>
                </div>
              </div>
            </div>
            {!block.resolved && (
              <Flex gap={8} justify="flex-end">
                <Button loading={submitting} onClick={() => act('reject')}>
                  取消
                </Button>
                <Button
                  type="primary"
                  icon={<ThunderboltOutlined />}
                  loading={submitting}
                  onClick={() => act('approve')}
                >
                  继续执行
                </Button>
              </Flex>
            )}
          </>
        ) : isQuestion ? (
          <>
            {questionList}
            {block.resolved ? (
              block.answer && (
                <div className="interrupt-answer">
                  <span className="interrupt-answer-label">你的回答</span>
                  {block.answer}
                </div>
              )
            ) : (
              <Flex justify="flex-end">
                <Button
                  type="primary"
                  loading={submitting}
                  disabled={questions.some((_, i) => !(answers[i] ?? '').trim())}
                  onClick={() => {
                    const trimmed = questions.map((_, i) => (answers[i] ?? '').trim());
                    // Single answer goes verbatim; multiple answers are numbered
                    // to match the question order the model sees.
                    const combined =
                      trimmed.length === 1
                        ? trimmed[0]
                        : trimmed.map((a, i) => `${i + 1}. ${a}`).join('\n');
                    void act('answer', { answer: combined });
                  }}
                >
                  回答
                </Button>
              </Flex>
            )}
          </>
        ) : (
          <>
            {/* 每条请求 = 文本行 + 下方参数块，与提问卡片的问题行同构 */}
            {(block.requests ?? []).map((req, i) => (
              <div key={i} className="interrupt-question">
                <div className="interrupt-question-text">
                  {(block.requests ?? []).length > 1 && (
                    <span className="interrupt-q-index">{i + 1}</span>
                  )}
                  <span>
                    请求执行
                    <Tag className="interrupt-tool-name">{toolDisplayName(req.tool_name)}</Tag>
                    {req.description && (
                      <span className="interrupt-request-desc">{req.description}</span>
                    )}
                  </span>
                </div>
                <pre className="interrupt-args">{JSON.stringify(req.args, null, 2)}</pre>
                {!block.resolved && (
                  <div className="interrupt-edit">
                    <Button
                      type="link"
                      size="small"
                      icon={<EditOutlined />}
                      loading={submitting}
                      onClick={() => {
                        setEditIndex(i);
                        setEditJson(JSON.stringify(req.args, null, 2));
                        setEditOpen(true);
                      }}
                    >
                      修改参数
                    </Button>
                  </div>
                )}
              </div>
            ))}
            {!block.resolved && (
              // 次要操作在左、主操作在最右，与提问 / 超限卡片的按钮排布一致。
              <Flex gap={8} justify="flex-end">
                <Button danger loading={submitting} onClick={() => act('reject')}>
                  拒绝
                </Button>
                <Button type="primary" loading={submitting} onClick={() => act('approve')}>
                  批准
                </Button>
              </Flex>
            )}
            <Modal
              title={`修改工具参数${(block.requests?.length ?? 0) > 1 ? `（第 ${editIndex + 1} 条请求）` : ''}`}
              open={editOpen}
              onCancel={() => setEditOpen(false)}
              onOk={() => {
                try {
                  const args = JSON.parse(editJson);
                  setEditOpen(false);
                  void act('edit', { edited_args: args, edit_index: editIndex });
                } catch {
                  message.error('参数不是合法 JSON');
                }
              }}
            >
              <Input.TextArea
                value={editJson}
                onChange={(e) => setEditJson(e.target.value)}
                rows={10}
                style={{ fontFamily: 'monospace', fontSize: 12 }}
              />
            </Modal>
          </>
        )
      }
    />
  );
});

/** 进入 ThoughtChain 的块类型。 */
type ChainBlock = Extract<Block, { type: 'reasoning' | 'tool' | 'plan' | 'subagent' }>;

/** reasoning/tool/plan/subagent → ThoughtChain 节点；状态图标由执行状态驱动。
 *  live 为消息级流式标记（计划清单等使用）；streaming 表示该块正是流式尾部。 */
function chainItem(
  block: ChainBlock,
  allBlocks: Block[],
  live: boolean,
  streaming: boolean,
  source: BlockSource,
): ThoughtChainItemType {
  switch (block.type) {
    case 'reasoning':
      return {
        key: block.id,
        icon: <BulbOutlined />,
        status: streaming ? 'loading' : undefined,
        title: '深度思考',
        collapsible: true,
        content: <ReasoningContent block={block} live={streaming} source={source} />,
      };
    case 'tool':
      return {
        key: block.id,
        title: (
          <Flex align="center" gap={8}>
            <span className="block-tool-name">{toolDisplayName(block.name)}</span>
            {block.kind !== 'tool' && <Tag style={{ marginInlineEnd: 0 }}>{block.kind}</Tag>}
            {block.status !== 'running' && (
              <span className="block-tool-duration">{block.duration_ms ?? 0} ms</span>
            )}
          </Flex>
        ),
        description:
          block.status === 'running'
            ? '执行中…'
            : block.files && block.files.length > 0
              ? <FileChips files={block.files} />
              : undefined,
        status: CHAIN_STATUS[block.status],
        collapsible: true,
        content: <ToolDetail block={block} source={source} />,
      };
    case 'plan': {
      const todos = block.todos;
      return {
        key: block.id,
        title: '任务规划',
        status: todos.some((t) => t.status === 'in_progress')
          ? 'loading'
          : todos.length > 0 && todos.every((t) => t.status === 'completed')
            ? 'success'
            : undefined,
        content: <PlanList block={block} live={live} />,
      };
    }
    case 'subagent': {
      const children = allBlocks.filter((b) => b.parent_block_id === block.id);
      return {
        key: block.id,
        title: `子智能体 · ${block.name}`,
        description: block.description,
        status: CHAIN_STATUS[block.status],
        collapsible: true,
        // 子块递归渲染：嵌套的块链展示子智能体的执行过程。
        // 子智能体一旦结束（ok/error/stopped），其内部所有块都不再流式，
        // 否则内部的思考/计划图标会在卡片收尾后继续转圈。
        content: (
          <BlocksRenderer
            blocks={children}
            live={live && block.status === 'running'}
            source={source}
            embedded
          />
        ),
      };
    }
  }
}

/** 外层折叠壳：流式时展开，结束后收成一行；用户手动开合过则尊重其选择。 */
function ProcessFold({
  streaming,
  title,
  children,
}: {
  streaming: boolean;
  title: ReactNode;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(streaming);
  const touchedRef = useRef(false);
  useEffect(() => {
    if (touchedRef.current) return;
    setExpanded(streaming);
  }, [streaming]);
  return (
    <Think
      className="block-process"
      expanded={expanded}
      loading={streaming}
      onExpand={(next) => {
        touchedRef.current = true;
        setExpanded(next);
      }}
      title={title}
    >
      {children}
    </Think>
  );
}

/** 一段连续的过程块：整组折叠成一行摘要，展开后是单条 ThoughtChain。 */
function ProcessGroup({
  blocks,
  allBlocks,
  live,
  streaming,
  source,
  embedded = false,
}: {
  blocks: ChainBlock[];
  allBlocks: Block[];
  /** 消息级流式标记：驱动计划清单等不依赖位置的状态。 */
  live: boolean;
  /** 组内最后一块正是消息的流式尾部。 */
  streaming: boolean;
  source: BlockSource;
  /** 嵌套在子智能体节点内：外层节点已是折叠容器，不再套一层 Think。 */
  embedded?: boolean;
}) {
  const tail = blocks[blocks.length - 1];
  // 流式时跟随最新节点展开。
  const followId = streaming && tail.type === 'reasoning' ? tail.id : undefined;
  const [expandedKeys, setExpandedKeys] = useState<string[]>(() =>
    followId ? [followId] : [],
  );
  const keysTouchedRef = useRef(false);
  useEffect(() => {
    if (keysTouchedRef.current) return;
    setExpandedKeys(followId ? [followId] : []);
  }, [followId]);

  const chain = (
    <ThoughtChain
      className="block-chain"
      items={blocks.map((b) =>
        chainItem(b, allBlocks, live, streaming && b.id === tail.id, source),
      )}
      expandedKeys={expandedKeys}
      onExpand={(keys) => {
        keysTouchedRef.current = true;
        setExpandedKeys(keys);
      }}
    />
  );
  if (embedded) return chain;

  const reasoningCount = blocks.filter((b) => b.type === 'reasoning').length;
  const toolCount = blocks.filter((b) => b.type === 'tool').length;
  const singleReasoning = blocks.length === 1 && blocks[0].type === 'reasoning';
  const summary = [`已完成 ${blocks.length} 步`];
  if (reasoningCount > 0) summary.push(`思考 ${reasoningCount} 次`);
  if (toolCount > 0) summary.push(`工具 ${toolCount} 次`);

  return (
    <ProcessFold
      streaming={streaming}
      title={
        streaming
          ? tail.type === 'reasoning'
            ? '深度思考中…'
            : '正在执行…'
          : singleReasoning
            ? '已深度思考'
            : summary.join(' · ')
      }
    >
      {chain}
    </ProcessFold>
  );
}

export default function BlocksRenderer({
  blocks,
  live,
  source,
  embedded = false,
}: {
  blocks: Block[];
  live: boolean;
  source: BlockSource;
  /** 子智能体节点内部：过程块直接平铺成链，不再套外层折叠。 */
  embedded?: boolean;
}) {
  const nodes: ReactNode[] = [];
  // 顶层块 = 无 parent 的块；子智能体的子块由对应节点递归渲染。
  const topLevel = blocks.filter((b) => !b.parent_block_id);
  // 后端没有独立的 reasoning_end 事件：一旦创建了任何后续块（工具/文本/
  // 子智能体…），前面的思考段必然已被关闭。因此只有位于序列末尾的块才
  // 可能仍在流式，已翻篇的思考/文本块不再跟随消息级的 live 转圈。
  const lastBlockId = topLevel[topLevel.length - 1]?.id;
  // 连续的过程块（思考/工具/计划/子智能体）归为一组：整组折叠成一行，
  // 组内合并为一条 ThoughtChain；文本等正文块会把相邻过程组隔开。
  let group: ChainBlock[] = [];
  const flushGroup = () => {
    if (group.length === 0) return;
    nodes.push(
      <ProcessGroup
        key={`group-${group[0].id}`}
        blocks={group}
        allBlocks={blocks}
        live={live}
        streaming={live && group[group.length - 1].id === lastBlockId}
        source={source}
        embedded={embedded}
      />,
    );
    group = [];
  };

  for (const block of topLevel) {
    const blockLive = live && block.id === lastBlockId;
    switch (block.type) {
      case 'reasoning':
      case 'tool':
      case 'plan':
      case 'subagent':
        group.push(block);
        break;
      case 'text':
        flushGroup();
        nodes.push(<Markdown key={block.id} text={block.text} live={blockLive} />);
        break;
      case 'notice':
        flushGroup();
        nodes.push(
          <Alert
            key={block.id}
            type="warning"
            showIcon
            message={block.text}
            style={{ margin: '6px 0' }}
          />,
        );
        break;
      case 'interrupt':
        flushGroup();
        nodes.push(<InterruptCard key={block.id} block={block} />);
        break;
      default:
        // attachments 只出现在用户消息里，助手气泡不渲染。
        break;
    }
  }
  flushGroup();
  return <>{nodes}</>;
}
