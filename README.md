<div align="center">
  <img src="frontend/logo.png" alt="Gantry" width="120" />
  <h1>Gantry Harness</h1>
  <h2>企业级功能完善轻量Harness平台</h2>
  设计优雅 · 架构清晰 · 轻量极简 · 理念超前 · 非AI速成 · 原创自研
</div>

---

-  :two_men_holding_hands: 多用户隔离的流式对话（思考/工具调用/规划/人工审批全状态展示）
-  :fireworks: 多模态文件上传（图片直接视觉理解、文档自动提取注入）
-  :date: 跨会话长期记忆
-  :lock: 沙箱隔离执行（每用户独立容器，不可用时自动回退本机执行）
-  :octopus: Skill（zip 安装）与 MCP 服务管理
-  :closed_book: 大模型与 Embedding 模型配置管理。
-  :books: 知识库/知识图谱 / 定时任务。
-  :sailboat: 子agent，上下文不爆炸。

![图片说明](docs/demo.png)
![图片说明](docs/demo2.png)

## 底层入门原理

https://gitee.com/ai-agents/minimal-harness.git

![输入图片说明](docs/agent-core-loop.png	 "屏幕截图")

## 部署资源

- **资源要求**：2 核 CPU / 2 GB 内存即可部署运行，轻量低耗。
- **支持平台**：Linux、Windows、macOS、开发板（如树莓派等 ARM 设备）。
- SQLite 3.51.1


## 环境要求

- Python **3.11+**
- Node.js **18+**（推荐 20+，可用 [nvm](https://github.com/nvm-sh/nvm) 安装管理）
- Docker（可选）：启用命令执行沙箱需要；未安装时自动回退本机执行，其余功能不受影响


## 体验地址
- 体验地址：http://42.192.5.192:7777/  (1M带宽比较慢)
- 禁止提问没有营养的问题：
  1. 你好
  2. 你是什么模型
  3. 你能做什么
- 体验地址禁止攻击

| 账号 | 密码 | 角色 |
|---|---|---|
| `admin` | `admin123456` | 管理员 |

- **初始化时机**：后端首次启动（用户表为空）时自动创建，幂等，不会覆盖已有账号。
- 可通过环境变量覆盖初始值：`GANTRY_DEFAULT_ADMIN_USERNAME` / `GANTRY_DEFAULT_ADMIN_PASSWORD`（仅首次初始化生效）。
- **安全提示**：管理员账号为共享账号，**演示模式下密码不支持在页面修改**（个人设置仅可改昵称），如需变更请直接更新数据库 `users.password_hash`（Argon2 哈希）；对外部署前建议通过环境变量 `GANTRY_DEFAULT_ADMIN_PASSWORD` 设置新初始密码。非演示部署（`GANTRY_DEMO_MODE=false`）管理员可在个人设置中正常改密。
- 其他用户通过登录页注册（普通成员）；管理员可在「设置 → 系统设置」关闭注册。演示模式下注册强制关闭且不可开启。

## 更新计划
1. 群聊专家团员工
2. 多消息通知通道:邮箱，钉钉，飞书

## 后端安装与运行

```bash
cd backend

# 1. 创建虚拟环境
python3 -m venv .venv

# 2. 安装依赖
.venv/bin/pip install -r requirements.txt

# 3. 初始化数据库（首次及模型变更后执行）
.venv/bin/alembic upgrade head

# 4. 启动开发服务（端口 8000）
.venv/bin/uvicorn app.main:app --reload --host 0.0.0.0 --port 8000
```

- 接口文档：http://localhost:8000/docs
- 健康检查：http://localhost:8000/api/health
- 首次启动自动在 `backend/data/` 生成 JWT 密钥与 Fernet 密钥文件，请妥善保管该目录。
- 首次启动自动完成数据库迁移，并初始化默认管理员账号（见下节）。



## 前端安装与运行

```bash
cd frontend

# 1. 安装依赖
npm install

# 2. 开发模式（端口 5173，/api 自动代理到后端 8000）
npm run dev

# 3. 类型检查 + 生产构建（产物在 dist/）
npm run build
```

浏览器访问 http://localhost:5173 。

## 生产部署（前后端分离）

```bash
# 前端构建
cd frontend && npm run build   # 产物 dist/ 交给 Nginx

# 后端生产启动
cd backend && .venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000 --workers 1
```

Nginx 要点：

```nginx
location / {
    root /path/to/gantry/frontend/dist;   # 改为实际部署路径
    try_files $uri $uri/ /index.html;
}
location /api/ {
    proxy_pass http://127.0.0.1:8000;
    proxy_buffering off;          # SSE 必须关闭缓冲
    proxy_read_timeout 3600s;
    proxy_set_header Connection "";
    proxy_http_version 1.1;
}
```

> 注意：RunManager 为进程内状态，后端请以 **单 worker** 运行；多 worker 需改造为共享运行状态（后续版本）。

## 使用 systemd 托管后端（生产推荐）

仓库内置 systemd 服务单元 `backend/etc/gantry-backend.service`（开机自启、崩溃自动重启、日志进入 journal），安装与运维方式如下。

### 安装 / 更新

```bash
# 1. 将单元文件复制到系统目录（首次安装或修改单元配置后执行）
cp backend/etc/gantry-backend.service /etc/systemd/system/

# 2. 重载 systemd 并启动（enable 表示开机自启）
systemctl daemon-reload
systemctl enable --now gantry-backend
```

### 查看状态与日志

```bash
systemctl status gantry-backend          # 运行状态
journalctl -u gantry-backend -f          # 实时日志
```

### 停止 / 重启

```bash
systemctl stop gantry-backend            # 停止服务
systemctl restart gantry-backend         # 重启服务（更新代码或依赖后执行）
```

> 注意：服务运行期间**不要再手动执行 uvicorn 占用 8000 端口**，否则 systemd 拉起的实例会因端口冲突反复启动失败（`Restart=always` 每 5 秒重试一次）。两种启动方式只保留一种，生产环境统一用 systemd。

# 使用
1. 进入设置->模型配置->添加大模型并测试连通性
2. 新建会话开始任务

## 加群讨论:先star
![输入图片说明](https://foruda.gitee.com/images/1701135401148608923/1ced4513_1451768.png "屏幕截图")

![输入图片说明](docs/pelican-bike-basket.gif "屏幕截图")

