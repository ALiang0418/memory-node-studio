# 回忆节点创作空间 MemoryNode Studio

朋友都是记忆上的节点。这是一个和朋友一起制作 AIGC 的实时节点画布网页：邀请制、同时在线、左下角聊天栏、中间下方创作对话框（对话生成自动放上画布）。各家 agent（Muse、WorkBuddy、ChatGPT、dsh……）都可以通过 REST API 或 MCP 接入，把成果直接放到同一张画布上；支持 MCP Apps 的宿主还能把画布界面直接嵌进对话里，不用开第二个窗口。

零依赖，只需要 Node.js ≥ 18。

## 快速启动

```bash
git clone <你的仓库地址> memory-node-studio
cd memory-node-studio
INVITE_CODE=改成你们的邀请码 npm start
# 打开 http://localhost:8787，输入名字和邀请码进入
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8787` | 端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `INVITE_CODE` | `memory-node` | 邀请码，**正式使用务必改掉** |
| `DATA_FILE` | `./data/db.json` | 数据文件 |
| `TOKEN_TTL_HOURS` | `24` | 用户令牌有效期（小时） |
| `AGENT_TOKEN_TTL_DAYS` | `7` | agent 令牌有效期（天） |

## 邀请朋友

1. 把服务器地址和邀请码发给她（局域网用你的内网 IP；异地需要把服务部署到有公网地址的机器上，或用内网穿透，见下）。
2. 她浏览器打开地址，输入名字和邀请码，就能和你同时在线：顶栏显示在线的人，节点、连线、聊天实时同步（SSE 推送）。
3. 画布操作：拖动节点、拖动画布平移；点节点在右侧改标题/内容/图片视频 URL；「连线到…」再点另一个节点完成连线；左下聊天栏聊天；中间下方创作对话框说一句想做什么，生成好自动放上画布，选中节点再生成会自动连线「接着做」。

节点类型：想法 / 剧本 / 资产 / 分镜 / 提示词 / 视频 / 图片 / 音频 / 笔记。图片、视频、音频节点填 URL 即可在画布上直接显示和播放；音频是独立音轨（配音/音乐/音效），拖 mp3/wav 进画布成节点后连到对应分镜/视频，底部时间线有独立音轨条可试听。

创作对话框当前是本地骨架生成（不调用付费 API）：按类型给出剧本/分镜/提示词的结构草稿。真正的生成由接入的 agent 完成——它生成好后通过 API 把节点放上画布，或更新已有节点内容。

## 各家 agent 接入

### 方式一：MCP（推荐，画布可嵌进对话）

支持 MCP 的工作台（WorkBuddy、ChatGPT、Muse、dsh 等）加一条 MCP 服务即可。两种传输：

**stdio（本地）**，在工作台的 MCP 配置里加：

```json
{
  "mcpServers": {
    "memory-node": {
      "command": "node",
      "args": ["/path/to/memory-node-studio/mcp.js"],
      "env": {
        "MEMORY_NODE_URL": "http://localhost:8787",
        "MEMORY_NODE_CODE": "你们的邀请码",
        "MEMORY_NODE_NAME": "她的agent名字"
      }
    }
  }
}
```

**HTTP（远程）**：把 MCP 地址指向 `http://<服务器地址>:8787/mcp`，请求头带 `Authorization: Bearer <令牌>` 或 `x-invite-code: <邀请码>`。

工具：`open_canvas`（打开画布，带 MCP Apps `ui://memory-node/canvas` 界面资源）、`register_agent`（登记并领取独立令牌）、`get_canvas`、`add_node`、`create_from_prompt`、`connect_nodes`、`send_chat`、`heartbeat`、`kick_member`（移除成员/agent）。

她在 WorkBuddy 里对话生成，成果通过工具自动上画布；说一句「打开画布」，支持 MCP Apps 的宿主会把画布嵌在对话里显示。她只需要把上面这段配置贴进 WorkBuddy 的 MCP 设置一次，之后只管对话。

### 方式二：REST API

```bash
# agent 登记领独立令牌（邀请码只在这一步用）
curl -X POST http://localhost:8787/api/agents \
  -H 'Content-Type: application/json' -H 'x-invite-code: 你们的邀请码' \
  -d '{"name":"她的agent","platform":"WorkBuddy"}'

# 之后带令牌干活
curl http://localhost:8787/api/canvas -H 'Authorization: Bearer <令牌>'
curl -X POST http://localhost:8787/api/nodes -H 'Authorization: Bearer <令牌>' \
  -H 'Content-Type: application/json' \
  -d '{"type":"video","title":"成片","url":"https://…/a.mp4","content":"第3镜"}'
curl -X POST http://localhost:8787/api/edges    -d '{"from":"<节点id>","to":"<节点id>","label":"接着做"}' -H 'Authorization: Bearer <令牌>' -H 'Content-Type: application/json'
curl -X POST http://localhost:8787/api/messages -d '{"text":"我放上去了"}' -H 'Authorization: Bearer <令牌>' -H 'Content-Type: application/json'
curl -X POST http://localhost:8787/api/heartbeat -H 'Authorization: Bearer <令牌>'
# 移除成员/agent：作废其全部令牌、断开实时连接（页面点顶栏「在线成员」→「移除」同效；不能移除自己）
curl -X POST http://localhost:8787/api/kick -d '{"name":"要移除的名字"}' -H 'Authorization: Bearer <令牌>' -H 'Content-Type: application/json'
```

接口一览：`GET /health`、`POST /api/join`（邀请码换短时令牌）、`GET /api/canvas`、`GET /api/events`（SSE 实时推送）、`POST /api/agents`、`POST /api/heartbeat`、`POST /api/kick`（移除成员，需鉴权，记审计）、`POST /api/nodes`、`PATCH /api/nodes/:id`（可带 `version` 做乐观锁，冲突返回 409）、`DELETE /api/nodes/:id`、`POST /api/create`、`POST /api/edges`、`POST /api/messages`、`GET /api/audit`、`GET /api/export`（导出备份）、`POST /api/import`（导入恢复）、`POST /mcp`。

## Render 一键部署（免费，推荐异地朋友用）

仓库根目录已备好 `render.yaml`（Blueprint）。步骤：

1. 把本项目推到你的 GitHub 仓库（公开私有都行）。
2. 打开 [Render 控制台](https://dashboard.render.com/) 注册/登录 → **New → Blueprint** → 选这个仓库 → Apply。Render 会按 `render.yaml` 建一个 **free** Web Service：启动命令 `npm start`、健康检查 `/health`、Node 20。
   - 也可以走 **New → Web Service** 选仓库，Render 同样会读 `render.yaml`；手动填的话：Runtime `Node`、Build Command 留空或 `npm install`、Start Command `npm start`、Plan 选 **Free**。
3. 部署时 Render 会让你填环境变量 **`INVITE_CODE`**（`render.yaml` 里标了 `sync: false`，不会写进仓库）：填你们自己的邀请码，别用默认值。`PORT` 不用填，平台自动注入，`server.js` 读 `process.env.PORT`。
4. 等部署完成（免费档构建约几分钟），拿到 `https://memory-node-studio-xxxx.onrender.com` 网址。
5. 把**网址 + 邀请码**发给朋友。她浏览器打开、输名字和邀请码就能和你同时在线；她的 WorkBuddy 按上文 MCP HTTP 方式指向 `https://<网址>/mcp`（带 `x-invite-code` 头）即可接入，画布可嵌进对话。
6. 以后改代码推 GitHub，Render 自动重新部署（`autoDeploy: true`）。

### 免费档限制（重要，先看）

- **15 分钟没人访问会休眠**：下次打开要等约 30–60 秒唤醒，页面登录按钮已提示。聊天/画布的实时连接（SSE）在休眠时断开，唤醒后刷新页面即可。
- **文件系统是临时的**：免费档没有持久磁盘，`data/db.json` 在每次重新部署、重启、休眠唤醒后**可能丢失**，画布会回到空白。令牌也随之失效，重新输邀请码进入即可。
- **防丢办法——定期导出备份**：顶栏「导出备份」按钮（或 `GET /api/export`，需令牌）下载一份 JSON（节点/连线/聊天，不含令牌）；丢了之后点「导入」选备份文件恢复（或 `POST /api/import`，`mode: "replace"` 覆盖恢复、`"merge"` 只补缺的节点）。**重要创作告一段落就导出一次**，存到自己电脑/网盘。
- 免费档每月有运行时长额度，朋友间趣味创作够用；要 24 小时在线和持久数据，再考虑升级付费档挂 Persistent Disk（把 `DATA_FILE` 指到挂载路径）或自有服务器。

数据导出/导入接口（均需鉴权：Bearer 令牌或 `x-invite-code` 头）：

```bash
curl https://<网址>/api/export -H 'Authorization: Bearer <令牌>' -o backup.json
curl -X POST https://<网址>/api/import -H 'Authorization: Bearer <令牌>' \
  -H 'Content-Type: application/json' -d '{"mode":"replace","data":<backup.json 内容>}'
```

## 其他公网部署（自有服务器）

任何能跑 Node 的机器都行：云服务器上 `INVITE_CODE=… PORT=8787 npm start`，再用 nginx/Caddy 反代并上 HTTPS（强烈建议，邀请码和令牌走明文 HTTP 会被截获）。没有服务器时可用内网穿透工具把本地 8787 端口映射出去，但注意邀请码强度。

## 安全设计

- 邀请码只用于换取短时令牌（用户 24 小时、agent 7 天，可调），换取接口按 IP 限流（每分钟 10 次失败后拒绝）；
- 每个 agent 独立令牌，节点署名到人/agent，所有写操作记审计日志（`GET /api/audit`）；
- 节点带 `version`，并发编辑冲突返回 409，不会互相覆盖；
- 数据存本地 JSON，经串行写队列 + 原子重命名落盘，每次保留 `db.json.bak` 备份；主文件损坏会自动从 `.bak` 恢复。**备份建议**：定期复制 `data/` 目录到别处；数据量大了可迁移 SQLite（WAL 模式）；
- MCP Apps 界面资源声明 CSP（只允许连接本服务器），协议版本固定：MCP `2025-06-18`、MCP Apps 规范 `2026-01-26`，升级时改 `server.js` 顶部常量并跑自测。

## 自测

```bash
npm test
```

覆盖：健康检查、邀请码鉴权与限流入口、加节点/连线/聊天、节点版本号冲突、SSE 实时推送与在线人数、agent 独立令牌与审计、数据导出/导入恢复、MCP HTTP 工具列表与调用、MCP Apps `ui://` 资源、MCP stdio、数据落盘与备份。

## 目录结构

```
memory-node-studio/
├── server.js          # 服务端：画布网页 + REST + SSE + MCP HTTP + MCP Apps
├── mcp.js             # MCP stdio 服务（给各家工作台接入）
├── public/index.html  # 画布界面（聊天栏左下、创作对话框中下）
├── render.yaml        # Render 免费部署 Blueprint
├── test/selftest.js   # 自测
├── data/              # 运行时数据（db.json + .bak，不进 git）
├── .env.example
└── LICENSE            # MIT
```

## 路线图

- 创作对话框接真实生成模型（图片/视频节点直出，模型可混用、风格统一）；
- 画布缩放、节点分组、多房间（多个空间）；
- SQLite 存储与账号体系；
- ~~发布到 GitHub 后补一键部署说明~~（已备 `render.yaml`，见上文 Render 一键部署）；

MIT License。
