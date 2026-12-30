import {
  BookOutlined,
  DeleteOutlined,
  FileTextOutlined,
  InboxOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Col,
  Divider,
  Drawer,
  Empty,
  Flex,
  Form,
  Input,
  Modal,
  Pagination,
  Popconfirm,
  Row,
  Spin,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
  Upload,
  message,
} from 'antd';
import dayjs from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type {
  KnowledgeBase,
  KnowledgeBaseDetail,
  KnowledgeDoc,
  KnowledgeDocStatus,
  KnowledgeSearchResult,
} from '../api/types';
import { useAuth } from '../stores/auth';
import { formatBytes } from '../utils/format';

const PAGE_SIZE = 8;

const DOC_STATUS: Record<KnowledgeDocStatus, { color: string; label: string }> = {
  pending: { color: 'default', label: '排队中' },
  indexing: { color: 'processing', label: '索引中' },
  done: { color: 'success', label: '已就绪' },
  error: { color: 'error', label: '失败' },
};

export default function KnowledgePage() {
  const demoMode = useAuth((s) => s.demoMode);
  const [bases, setBases] = useState<KnowledgeBase[]>([]);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [form] = Form.useForm<{ name: string; description?: string; graph_enabled?: boolean }>();

  // 详情抽屉：点开卡片才拉取文档列表，索引进行中时轮询刷新
  const [detailId, setDetailId] = useState<string | null>(null);
  const [detail, setDetail] = useState<KnowledgeBaseDetail | null>(null);
  const [uploading, setUploading] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [query, setQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<KnowledgeSearchResult | null>(null);

  const refresh = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      setBases(await api<KnowledgeBase[]>('/knowledge'));
    } catch (err) {
      if (!silent) message.error(err instanceof Error ? err.message : '加载失败');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string, silent = false) => {
    try {
      const data = await api<KnowledgeBaseDetail>(`/knowledge/${id}`);
      setDetail(data);
    } catch (err) {
      if (!silent) message.error(err instanceof Error ? err.message : '加载失败');
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setDetail(null);
    setResult(null);
    setQuery('');
    if (detailId) void loadDetail(detailId);
  }, [detailId, loadDetail]);

  const indexing =
    detail?.documents.some((d) => d.status === 'pending' || d.status === 'indexing') ??
    false;

  useEffect(() => {
    if (!detailId || !indexing) return;
    const timer = setInterval(() => {
      void loadDetail(detailId, true);
      void refresh(true);
    }, 2500);
    return () => clearInterval(timer);
  }, [detailId, indexing, loadDetail, refresh]);

  const create = async () => {
    const values = await form.validateFields();
    setCreating(true);
    try {
      const base = await api<KnowledgeBase>('/knowledge', {
        method: 'POST',
        body: JSON.stringify({
          name: values.name,
          description: values.description ?? '',
          graph_enabled: values.graph_enabled ?? false,
        }),
      });
      message.success(`知识库「${base.name}」已创建，上传文档即可开始检索`);
      setCreateOpen(false);
      form.resetFields();
      await refresh(true);
      setDetailId(base.id);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '创建失败');
    } finally {
      setCreating(false);
    }
  };

  const uploadDoc = async (file: File) => {
    if (!detailId) return;
    setUploading(true);
    try {
      const formData = new FormData();
      formData.append('file', file);
      await api(`/knowledge/${detailId}/documents`, { method: 'POST', body: formData });
      message.success(`「${file.name}」已上传，正在后台索引`);
      await loadDetail(detailId, true);
      await refresh(true);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '上传失败');
    } finally {
      setUploading(false);
    }
  };

  const removeDoc = async (doc: KnowledgeDoc) => {
    if (!detailId) return;
    try {
      await api(`/knowledge/${detailId}/documents/${doc.id}`, { method: 'DELETE' });
      message.success('已删除文档及其索引');
      await loadDetail(detailId, true);
      await refresh(true);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const removeBase = async () => {
    if (!detailId) return;
    try {
      await api(`/knowledge/${detailId}`, { method: 'DELETE' });
      message.success('知识库已删除');
      setDetailId(null);
      await refresh(true);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const reindex = async () => {
    if (!detailId) return;
    setReindexing(true);
    try {
      await api(`/knowledge/${detailId}/reindex`, { method: 'POST' });
      message.success('已开始重建索引，全部文档将用当前 Embedding 模型重新向量化');
      await loadDetail(detailId, true);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '重建索引失败');
    } finally {
      setReindexing(false);
    }
  };

  const search = async () => {
    if (!detailId || !query.trim()) return;
    setSearching(true);
    try {
      setResult(
        await api<KnowledgeSearchResult>(`/knowledge/${detailId}/search`, {
          method: 'POST',
          body: JSON.stringify({ query: query.trim(), k: 5 }),
        }),
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '检索失败');
    } finally {
      setSearching(false);
    }
  };

  const paged = bases.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  return (
    <div>
      <Flex justify="space-between" align="center" style={{ marginBottom: 16 }}>
        <div>
          <Typography.Title level={4} style={{ margin: 0 }}>
            知识库
          </Typography.Title>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            上传文档构建私有知识库，Agent 通过 search_knowledge 检索增强回答。点击卡片管理文档
          </Typography.Text>
        </div>
        <Tooltip title={demoMode ? '演示模式下不可创建' : ''}>
          <span>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              disabled={demoMode}
              onClick={() => setCreateOpen(true)}
            >
              创建知识库
            </Button>
          </span>
        </Tooltip>
      </Flex>

      {bases.length === 0 && !loading ? (
        <Card>
          <Empty
            image={<InboxOutlined style={{ fontSize: 48, color: '#c7d2fe' }} />}
            description={
              <Typography.Text type="secondary">
                暂无知识库，创建一个并上传 pdf / txt / md / docx 文档试试
              </Typography.Text>
            }
          />
        </Card>
      ) : (
        <Row gutter={[16, 16]}>
          {paged.map((kb) => (
            <Col key={kb.id} xs={24} sm={12} lg={8} xl={6}>
              <Card
                hoverable
                loading={loading}
                style={{ height: '100%' }}
                styles={{ body: { padding: 16 } }}
                onClick={() => setDetailId(kb.id)}
              >
                <Flex align="center" gap={8}>
                  <BookOutlined style={{ color: '#4f46e5', fontSize: 16 }} />
                  <span style={{ fontWeight: 600 }}>{kb.name}</span>
                  {kb.needs_reindex ? (
                    <Tag color="warning">需重建索引</Tag>
                  ) : (
                    <Tag color="success">已就绪</Tag>
                  )}
                </Flex>
                <p
                  style={{
                    color: '#6b7280',
                    fontSize: 12.5,
                    minHeight: 40,
                    margin: '10px 0',
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                    overflow: 'hidden',
                  }}
                >
                  {kb.description || '（无描述）'}
                </p>
                <Flex justify="space-between" align="center">
                  <span style={{ color: '#c0c4cc', fontSize: 12 }}>
                    <FileTextOutlined /> {kb.doc_count} 篇文档 · {kb.chunk_count} 块
                    {kb.graph_enabled ? ` · ${kb.triple_count} 三元组` : ''}
                  </span>
                  <span style={{ color: '#c0c4cc', fontSize: 12 }}>
                    {dayjs(kb.updated_at).format('MM-DD HH:mm')}
                  </span>
                </Flex>
              </Card>
            </Col>
          ))}
        </Row>
      )}

      {bases.length > PAGE_SIZE && (
        <Flex justify="center" style={{ marginTop: 20 }}>
          <Pagination
            size="small"
            current={page}
            pageSize={PAGE_SIZE}
            total={bases.length}
            showSizeChanger={false}
            onChange={setPage}
          />
        </Flex>
      )}

      <Modal
        title="创建知识库"
        open={createOpen}
        confirmLoading={creating}
        okButtonProps={{ disabled: demoMode }}
        onOk={() => void create()}
        onCancel={() => setCreateOpen(false)}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" style={{ marginTop: 12 }}>
          <Form.Item
            name="name"
            label="名称"
            rules={[{ required: true, message: '请输入知识库名称' }]}
          >
            <Input placeholder="如：产品文档库" maxLength={64} />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea
              placeholder="说明知识库内容，Agent 会据此判断何时检索"
              maxLength={255}
              rows={3}
            />
          </Form.Item>
          <Form.Item
            name="graph_enabled"
            label="启用知识图谱"
            valuePropName="checked"
            tooltip="索引时用默认对话模型从文档抽取实体关系三元组，检索时沿图谱关联扩展；构建较慢且消耗模型 token"
          >
            <Switch />
          </Form.Item>
        </Form>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          使用「设置 → 模型配置」中的默认 Embedding 模型进行向量化
        </Typography.Text>
      </Modal>

      <Drawer
        title={
          detail && (
            <Flex align="center" gap={8}>
              <BookOutlined style={{ color: '#4f46e5' }} />
              <span>{detail.name}</span>
              {indexing && <Tag color="processing">索引中</Tag>}
            </Flex>
          )
        }
        width={680}
        open={!!detailId}
        onClose={() => setDetailId(null)}
        extra={
          detail && (
            <Tooltip title={demoMode ? '演示模式下不可删除' : ''}>
              <Popconfirm
                title="删除该知识库？"
                description="全部文档与向量索引将一并删除"
                disabled={demoMode}
                onConfirm={() => void removeBase()}
              >
                <span>
                  <Button size="small" danger icon={<DeleteOutlined />} disabled={demoMode}>
                    删除知识库
                  </Button>
                </span>
              </Popconfirm>
            </Tooltip>
          )
        }
      >
        {!detail ? (
          <Flex justify="center" style={{ padding: 40 }}>
            <Spin />
          </Flex>
        ) : (
          <>
            {detail.needs_reindex && (
              <Alert
                type="warning"
                showIcon
                style={{ marginBottom: 12 }}
                message="建库时的 Embedding 模型与当前默认模型不一致，检索已暂停"
                description="重建索引会用当前默认模型重新向量化全部文档。"
                action={
                  <Tooltip title={demoMode ? '演示模式下不可操作' : ''}>
                    <span>
                      <Button
                        size="small"
                        loading={reindexing}
                        disabled={demoMode}
                        onClick={() => void reindex()}
                      >
                        重建索引
                      </Button>
                    </span>
                  </Tooltip>
                }
              />
            )}
            <Typography.Paragraph type="secondary" style={{ fontSize: 12.5 }}>
              {detail.description || '（无描述）'} · Embedding 模型：{detail.embedding_model}
              {detail.graph_enabled && ` · 三元组：${detail.triple_count}`}
            </Typography.Paragraph>

            <Flex justify="space-between" align="center" style={{ marginBottom: 12 }}>
              <Typography.Text strong>文档（{detail.documents.length}）</Typography.Text>
              <Flex gap={8}>
                {!detail.needs_reindex && detail.documents.length > 0 && (
                  <Tooltip
                    title={
                      demoMode ? '演示模式下不可操作' : '用当前默认 Embedding 模型重新向量化全部文档'
                    }
                  >
                    <span>
                      <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        loading={reindexing}
                        disabled={demoMode}
                        onClick={() => void reindex()}
                      >
                        重建索引
                      </Button>
                    </span>
                  </Tooltip>
                )}
                <Tooltip title={demoMode ? '演示模式下不可上传' : ''}>
                  <span>
                    <Upload
                      // MIME+扩展名双写：纯扩展名在 Linux GTK/portal 选择器下
                      // 会把 .txt/.md 过滤掉。
                      accept="application/pdf,text/plain,text/markdown,.pdf,.txt,.md,.docx"
                      showUploadList={false}
                      disabled={demoMode || detail.needs_reindex}
                      beforeUpload={(file) => {
                        void uploadDoc(file as File);
                        return false;
                      }}
                    >
                      <Button
                        size="small"
                        type="primary"
                        icon={<UploadOutlined />}
                        loading={uploading}
                        disabled={demoMode || detail.needs_reindex}
                      >
                        上传文档
                      </Button>
                    </Upload>
                  </span>
                </Tooltip>
              </Flex>
            </Flex>

            <Table<KnowledgeDoc>
              size="small"
              rowKey="id"
              dataSource={detail.documents}
              pagination={false}
              locale={{ emptyText: '暂无文档，上传 pdf / txt / md / docx 开始构建索引' }}
              columns={[
                {
                  title: '文档',
                  dataIndex: 'name',
                  ellipsis: true,
                },
                {
                  title: '大小',
                  dataIndex: 'size',
                  width: 90,
                  render: (v: number) => formatBytes(v),
                },
                { title: '分块', dataIndex: 'chunks', width: 60 },
                ...(detail.graph_enabled
                  ? [
                      {
                        title: '三元组',
                        dataIndex: 'triples',
                        width: 90,
                        render: (v: number, doc: KnowledgeDoc) =>
                          doc.graph_error ? (
                            <Tooltip title={doc.graph_error}>
                              <Tag color="warning">抽取失败</Tag>
                            </Tooltip>
                          ) : (
                            v
                          ),
                      },
                    ]
                  : []),
                {
                  title: '状态',
                  dataIndex: 'status',
                  width: 90,
                  render: (s: KnowledgeDocStatus, doc) => {
                    const tag = <Tag color={DOC_STATUS[s].color}>{DOC_STATUS[s].label}</Tag>;
                    return s === 'error' && doc.error ? (
                      <Tooltip title={doc.error}>{tag}</Tooltip>
                    ) : (
                      tag
                    );
                  },
                },
                {
                  title: '',
                  width: 40,
                  render: (_, doc) => (
                    <Tooltip title={demoMode ? '演示模式下不可删除' : ''}>
                      <Popconfirm
                        title="删除该文档及其索引？"
                        disabled={demoMode}
                        onConfirm={() => void removeDoc(doc)}
                      >
                        <span>
                          <Button
                            size="small"
                            type="text"
                            danger
                            icon={<DeleteOutlined />}
                            disabled={demoMode}
                          />
                        </span>
                      </Popconfirm>
                    </Tooltip>
                  ),
                },
              ]}
            />

            <Divider style={{ margin: '16px 0' }} />
            <Typography.Text strong>检索测试</Typography.Text>
            <Input.Search
              placeholder="输入问题，测试向量检索效果"
              enterButton={<SearchOutlined />}
              loading={searching}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onSearch={() => void search()}
              style={{ margin: '8px 0 12px' }}
            />
            {result && (
              <Spin spinning={searching}>
                {result.notes.map((note) => (
                  <Alert key={note} type="info" showIcon message={note} style={{ marginBottom: 8 }} />
                ))}
                {result.hits.length === 0 && result.notes.length === 0 ? (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="未检索到相关内容" />
                ) : (
                  result.hits.map((hit, i) => (
                    <Card key={i} size="small" style={{ marginBottom: 8 }}>
                      <Flex justify="space-between" style={{ marginBottom: 4 }}>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          <FileTextOutlined /> {hit.document}
                        </Typography.Text>
                        <Flex gap={4}>
                          {hit.via === 'graph' && <Tag color="geekblue">图谱扩展</Tag>}
                          <Tag>相关度 {hit.score.toFixed(3)}</Tag>
                        </Flex>
                      </Flex>
                      {hit.relations.length > 0 && (
                        <Flex gap={4} wrap style={{ marginBottom: 4 }}>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            关联关系：
                          </Typography.Text>
                          {hit.relations.map((r) => (
                            <Tag key={r} style={{ fontSize: 12 }}>
                              {r}
                            </Tag>
                          ))}
                        </Flex>
                      )}
                      <Typography.Paragraph
                        style={{ fontSize: 12.5, marginBottom: 0, whiteSpace: 'pre-wrap' }}
                        ellipsis={{ rows: 4, expandable: true }}
                      >
                        {hit.text}
                      </Typography.Paragraph>
                    </Card>
                  ))
                )}
              </Spin>
            )}
          </>
        )}
      </Drawer>
    </div>
  );
}