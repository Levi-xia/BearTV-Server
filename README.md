# BearTV Server

BearTV Server 是熊熊TV客户端的统一后端，为 Web、Android、iPhone 和 iPad 提供账号、云端播放记录同步以及“一起看”房间能力。

客户端本身负责 CMS 资源解析、媒体代理、播放器、密码校验和本地数据。服务端不保存影视文件，不代理视频流，也不保存 CMS 地址或请求头。

## BearTV 生态

| 项目 | 定位 |
| --- | --- |
| [BearTv-App](https://github.com/Levi-xia/BearTV-App) | Android TV、Android 手机/平板和 iOS/iPadOS 客户端 |
| [BearTv-Web](https://github.com/Levi-xia/BearTv-Web) | 浏览器端影视应用，提供多源搜索、播放、弹幕、本地与云端播放记录和一起看 |
| [BearTv-Server](https://github.com/Levi-xia/BearTV-Server) | 当前仓库。统一账号、云端播放记录和房间后端 |

App 与 Web 是前端客户端，Server 是二者可共同连接的统一后端。三端通过同一 CMS
`sourceId` 识别资源，通过账号会话关联云端播放记录和房间成员。

## 能力

- 用户名/密码登录，登录会话固定有效期为 15 天。
- 不透明 Bearer token；数据库只保存 token 的 SHA-256 摘要。
- 云端播放记录和集数进度同步，并与游客本地记录隔离。
- 记录按账号隔离，支持增量上传、幂等 mutation、删除和清空水位线。
- 普通账号、管理员账号、账号停用、密码重置和会话撤销。
- 登录失败限流，不保存明文 IP。
- “一起看”房间创建、邀请、加入、退出、房主转移、成员上限和聊天。
- WebSocket 实时同步播放、暂停、进度、倍速和切集。
- 房间按统一的 CMS source ID 精确匹配，并要求账号登录。
- 数据自动清理：历史与进度保留 30 天，过期会话和房间由定时任务回收。

## 技术架构

BearTV Server 当前使用 Cloudflare Workers 平台：

| 组件 | 用途 |
| --- | --- |
| API Worker | 账号、会话、播放记录、管理接口和房间入口 |
| Rooms Worker | 私有 Service Binding，承载房间请求 |
| D1 | 用户、会话、播放记录、登录限流和房间快照 |
| Durable Object | 房间实时状态、WebSocket、连接票据和定时清理 |

API Worker 对公网提供 HTTPS/WebSocket；Rooms Worker 只通过 Service Binding 访问，不配置公网域名。

## 前置条件

- Node.js 22.13 或更高版本。
- npm。
- Cloudflare 账号。
- 一个由你自己管理的域名，并已接入 Cloudflare。
- 若要完整部署 Web，必须为 Web 和 API 准备你自己的 HTTPS 域名。

本地开发和测试不需要 Cloudflare 账号；生产部署需要 Wrangler 登录和可用的 Workers/D1 配额。

## 配置文件策略

仓库只提交不含真实部署信息的示例：

```text
wrangler.api.example.toml
wrangler.rooms.example.toml
```

第一次运行会自动复制为本地文件：

```text
wrangler.api.local.toml
wrangler.rooms.local.toml
```

两个 `.local.toml` 文件已经加入 `.gitignore`。域名、D1 ID、Worker 名称和环境定制只应写入本地文件。

也可以手动初始化：

```bash
npm run config:init
```

如需把私有配置放在其他路径：

```bash
export BEARTV_API_CONFIG=/path/to/api.toml
export BEARTV_ROOMS_CONFIG=/path/to/rooms.toml
```

本地敏感文件被误删或丢失时，示例文件不会包含生产配置，请提前做好安全备份。

## 快速本地启动

```bash
npm install
npm run config:init
```

本地示例使用：

- API：`http://127.0.0.1:8787`
- Rooms：`http://127.0.0.1:8788`
- `ORIGIN_MODE=any`，方便不同前缀的 Web 本地开发地址联调。
- D1 展示用占位 ID，只用于本地模式。

启动两个 Worker：

```bash
npm run dev
```

首次本地使用需要初始化 D1 和管理员。建议先停止 `npm run dev`，再在另一个终端执行：

```bash
npm run db:migrate:local
npm run admin:init:local
npm run dev
```

管理员密码通过交互式终端输入，不会显示、写入命令行参数或写入 SQL 文件。

健康检查：

```bash
curl http://127.0.0.1:8787/api/v1/health
curl http://127.0.0.1:8787/api/v1/capabilities
```

## 房间来源 ID

服务端不维护 CMS 来源白名单。创建房间和切换剧集时只校验 `sourceId` 格式，并按该 ID 原样保存和同步。

- `sourceId` 必须为 1-64 位小写字母、数字、下划线或短横线。
- 创建客户端和参与客户端必须配置完全相同的 `sourceId`。
- 如果参与客户端没有对应来源，应在客户端提示无法切换资源。
- `/capabilities` 只返回房间能力，不返回任何来源列表。
- 服务端不校验 CMS 地址、请求头或媒体是否仍可用。

## 来源校验

API 支持三种 CORS/WebSocket Origin 模式：

### `any`

仅适合本地开发，允许任意网页来源。

### `subdomain`

生产推荐模式，只允许指定域名下的 HTTPS 子域名：

```toml
[vars]
ORIGIN_MODE = "subdomain"
ORIGIN_SUFFIX = "example.com"
```

根域名、HTTP、自定义端口和相似后缀不会被允许。

### `allowlist`

需要精确控制来源时使用完整 Origin 列表：

```toml
[vars]
ORIGIN_MODE = "allowlist"
ALLOWED_ORIGINS = "https://app.example.com,https://player.example.com"
```

原生客户端通常不发送 Origin，仍通过 Bearer 会话授权。生产环境禁止使用 `ORIGIN_MODE=any`。

## 快速生产部署

### 1. 安装与登录

```bash
npm install
npm run config:init
npx wrangler login
npx wrangler whoami
```

### 2. 编辑私有配置

在 `wrangler.api.local.toml` 和 `wrangler.rooms.local.toml` 中配置自己的 Worker 名称和 D1 名称。

在 `wrangler.api.local.toml` 中配置：

- API 自定义域名。
- `ORIGIN_MODE`。
- `ORIGIN_SUFFIX` 或 `ALLOWED_ORIGINS`。
- Room Worker 的 Service Binding 名称。

在 `wrangler.rooms.local.toml` 中配置：

- 与 API Worker 完全相同的 D1 ID。

示例中的生产路由默认被注释，`workers_dev=false`。绑定自己的 API 域名时再启用路由。

### 3. 创建 D1

```bash
npx wrangler d1 create beartv-server-db
```

把命令输出的 `database_id` 填入两个私有 Wrangler 配置。两处 ID 必须相同，生产脚本会拒绝全零占位 ID。

### 4. 初始化数据库和管理员

```bash
npm run db:migrate:production
npm run admin:init:production
```

数据库迁移和管理员初始化都使用交互式命令，不会把管理员密码写入 Git 或日志。

### 5. 部署

```bash
npm run deploy:production
```

该命令先部署私有 Rooms Worker，再部署 API Worker。也可以手动执行：

```bash
npx wrangler deploy -c wrangler.rooms.local.toml
npx wrangler deploy -c wrangler.api.local.toml
```

### 6. 验证

将下面地址替换为你自己的 API 域名：

```bash
curl -fsS https://api.example.com/api/v1/health
curl -fsS https://api.example.com/api/v1/capabilities
```

Web 配置中的 `BEARTV_API_URL` 应指向该 API 地址。Web 部署平台不受限制，但 Web 域名必须先满足 Server 的 Origin 校验规则。

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `npm run config:init` | 创建被 Git 忽略的本地 Wrangler 配置 |
| `npm run dev` | 同时启动 API 和 Rooms Worker |
| `npm run check` | 检查 JS 语法和部署配置 |
| `npm test` | 运行账号、同步和房间测试 |
| `npm run db:migrate:local` | 初始化本地 D1 |
| `npm run db:migrate:production` | 初始化生产 D1 |
| `npm run admin:init:local` | 初始化本地管理员 |
| `npm run admin:init:production` | 初始化生产管理员 |
| `npm run deploy:production` | 部署 Rooms Worker 和 API Worker |

## API 概览

| 接口 | 用途 |
| --- | --- |
| `GET /api/v1/health` | 服务健康检查 |
| `GET /api/v1/capabilities` | 服务能力、初始化状态和房间能力 |
| `POST /api/v1/auth/login` | 登录 |
| `GET /api/v1/auth/me` | 当前账号和云端记录 |
| `POST /api/v1/auth/logout` | 注销当前会话 |
| `POST /api/v1/auth/password` | 修改密码 |
| `GET/DELETE /api/v1/auth/sessions` | 查看或撤销设备会话 |
| `GET /api/v1/playback` | 拉取云端播放记录 |
| `POST /api/v1/playback/sync` | 提交播放记录变化 |
| `/api/v1/watch/rooms/*` | 创建、加入和控制一起看房间 |
| `/api/v1/admin/*` | 管理员账号管理 |

播放记录历史 key 为 `sourceId::id`，进度 key 为 `sourceId_id_line_episode`。历史保留 30 天，每个账号最多保存 50 条历史和 500 条进度。

## 安全说明

- 服务端只保存会话 token 的哈希。
- 密码使用独立随机盐和 PBKDF2-SHA256。
- 修改密码、停用账号或管理员重置密码会撤销相应会话。
- 登录按 IP 哈希和用户名分别限流。
- 房间连接票据只使用一次，有效期为 60 秒，并绑定账号、房间和 Origin。
- 真实配置、D1 ID、域名和来源列表不得提交到 Git。
- 已经进入 Git 历史的信息不能通过普通后续提交删除；公开仓库应使用全新的历史。

仓库不会包含 `.dev.vars`、`.env`、`.local.toml`、密钥、私钥、本地数据库或 Wrangler 缓存。发布源码压缩包或容器镜像前仍应检查这些文件没有被打包。

## 测试

```bash
npm run check
npm test
```

测试覆盖：

- CORS 和子域名来源校验。
- 15 天会话、过期和撤销。
- 播放记录隔离、幂等同步和删除水位线。
- 登录限流和管理员权限。
- 房间邀请、票据、成员上限、聊天、房主操作、到期和故障恢复。

## 限制

- 当前实现依赖 Cloudflare Workers、D1 和 Durable Objects，不提供完全自托管的 NAS 版本。
- 服务端不提供影视内容、CMS 代理、媒体转发或 DRM 能力。
- 房间依赖各端使用相同的 CMS `sourceId`；服务端不维护来源白名单。
- Web、Vercel、NAS 和本地部署都需要能够访问 API 地址，并满足 Origin 校验。

## 许可证

本项目采用 [GNU Affero General Public License v3.0](LICENSE)，SPDX 标识为
`AGPL-3.0-only`。

- 可以自由使用、修改和分发本项目及其衍生作品。
- 分发修改版本时，必须继续使用 AGPL-3.0，并按许可证要求提供对应源码。
- 如果修改后的程序通过网络向用户提供服务，必须按 AGPL-3.0 第 13 条向这些用户
  提供对应源码。
- AGPL-3.0 是 OSI 认可的开源许可证。

## 声明

本项目仅提供账号、记录同步和房间状态同步等基础服务，不内置、不保存、不分发影视内容或播放地址。使用者应自行确保所接入数据源、部署区域和实际用途符合当地法律法规及第三方服务条款。
