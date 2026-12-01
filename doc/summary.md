### 项目概述

`@kne/fastify-app-manager` 是面向可信团队内部的 **单机应用市场** Fastify 插件：上传 Fullstack Biz App 的 zip 版本、由 PM2 拉起独立 Node 进程、按分配端口反代访问，并提供管理 API、文件日志与 SSE 实时推送。kne 宿主可另引 `@kne/fastify-app-manager/host`（`createKneHostOptions`）生成租户/权限/文件等默认钩子，租户上下文走 `@kne/fastify-kv-cache`。

适用场景：内网/堡垒机上的业务应用集中托管；不负责多机编排、硬磁盘配额或 WebSocket 升级。

> **关键设计**：子应用前端通过部署时注入的 `runtimePublicUrl` / `runtimeApiUrl` 感知对外前缀；网关对路径模式剥前缀反代，并改写 Location / Cookie / 文本 body 兜底（JS 脚本不改写，避免与 runtimeApiUrl 重复拼前缀）。Scheme B（子进程挂 `APP_BASE_PATH`）已弃用。
>
> **存储隔离**：同时注入 `window.__LOCAL_STORAGE_PREFIX="<应用名>"`，`@kne/local-storage`（≥0.1.2，`@kne/token-storage` 底层依赖）读到后自动给 key 加 `<应用名>:` 前缀，避免同源挂载的子应用与宿主、其它子应用互相覆盖登录 token 等本地存储。

### 核心架构与流程

```
Client / Admin UI
       ↓
   Nginx (TLS)
       ↓
 Host Fastify
       ├→ createAuthenticate()（默认 admin）
       ├→ Management API  {prefix}/app/*
       ├→ 其它宿主路由
       └→ Gateway
            ├→ Host = app.domain  → 透明反代 127.0.0.1:{port}
            └→ /app/{name}/*      → 剥前缀反代 127.0.0.1:{port}
                                       ↑
                                  PM2 进程 + logs/*.log + SSE
```

| 节点 | 说明 |
|------|------|
| Management API | 创建应用、上传版本、部署、启停、日志；均走 `createAuthenticate` |
| Domain gateway | Host 精确匹配且状态为 `running` 时透明反代，不改写路径 |
| Path gateway | `/app/{name}` 剥前缀；改写绝对路径 Location、Cookie Path、文本类 body |
| 未运行兜底 | 应用存在但未 `running` 时，网关返回 503 状态页（已停止 / 启动中 / 异常 / 未部署），接口请求返回 JSON，不再落到宿主 404；`/app/{name}` 下应用不存在时返回 404「应用不存在」页 |
| PM2 | 每应用一进程，名 `app-manager__{hostName}__{name}`（`hostName` 默认取 `cwd` 的 `package.json` 的 `name`，宿主须把 `server/package.json` 的 `name` 写成宿主名，或显式传 `hostName`）；stdout/stderr 由 PM2 落 `appsRoot/{name}/logs`，插件按大小/按天切分归档 |
| Bootstrap | `onReady` 连接 PM2、挂 log bus（只推 SSE）、启动日志切分与负载采样定时器；**异步**并行：目录完好的托管应用立即 `syncAllStatuses`，缺当前版本目录的应用按版本 `fileId` 逐个补回后再单独拉起，最后清理非当前版本目录（均不阻塞父应用 ready） |

#### 部署时序

```
uploadVersion (zip / fileId)
       ↓
 校验包格式 → SQL 写入版本记录；multipart 解压并 npm install 后保留目录，fileId 不保留目录
       ↓
deploy(versionId)
       ↓
 目录缺失则按 fileId 解压 + npm install → 数据库 SQL 覆盖写回
       ↓
 按 env.schema.json 校验环境变量（不通过即 400，不切版本、不启动）
       ↓
 status=deploying → 可选 SQL 迁移 → inject entryHtml → pm2.start → 清理其它版本目录
       ↓（立即返回）
 后台 healthCheck → running / error
```

### 核心概念详解

#### 应用与版本

| 概念 | 说明 |
|------|------|
| **App** | 元信息、分配端口、env、pm2Config、状态机；落盘目录 `appsRoot/{name}` |
| **AppVersion** | 一次 zip 上传产物；`artifactPath` 为解压目录（有 `fileId` 的版本只在当前部署时常驻磁盘），SQL 脚本存于 `migrationFiles`；部署时按 id 或 version 选择 |
| **端口池** | 默认 `4000–7999`，创建时分配未占用端口；`PORT` 强制写入子进程 env |

#### 状态机

| 状态 | 说明 | 典型流转 |
|------|------|----------|
| `idle` | 已创建、未部署 | → `deploying` |
| `deploying` | 正在拉起 / 健康检查中 | → `running` / `error` |
| `running` | 健康检查通过 | → `stopped` / `deploying`（重启） |
| `stopped` | 已 stop | → `deploying`（start） |
| `error` | 启动失败或健康检查超时 | → `deploying`（重新部署/start） |

#### 路径注入与网关

| 模式 | 注入的 runtime* | 网关行为 |
|------|-----------------|----------|
| 未绑定 domain | `/app/{name}` | 剥前缀 + Location/Cookie/body 改写 |
| 已绑定 domain | `/` | Host 匹配后透明反代，不剥前缀 |

> **注意**：axios 等对绝对路径 `/api` 会忽略 `baseURL` 的 path 段。子应用前端应使用 Router `basename`，并对以 `/` 开头的请求补上 `runtimeApiUrl` 前缀。

#### 环境变量

| 来源 | 优先级与规则 |
|------|----------------|
| 宿主 `passthroughEnvKeys` | 仅注入白名单键的当前值；API **不回传**宿主值，只暴露键名列表 |
| 应用 `env` | 覆盖透传键；响应中匹配 `secretEnvKeyPattern` **或**显式 `secretEnvKeys` 的键显示为 `********` |
| `PORT` | 始终强制为分配端口，不可被 app.env 覆盖 |
| `save-env` patch | `null` 删除键；`********` 对 secret 键表示保持原值 |
| 显式密钥 | 存于 `options.secretEnvKeys`；`save-env` 可传 `secretEnvKeys` 将普通键标为密钥；响应顶层回传合并后的键名列表（不含明文） |
| 默认托管库 | `defaultAppDb`（默认 `appsRoot/_shared/apps-data.sqlite`），与宿主主库强制分离；应用未配 `DB_*` 时注入 |
| 应用自有库 | 应用 `env` 含完整 `DB_*` 且 `DB_DEDICATED=true` 时才为独享库（`dbScope=dedicated`）；未开启时即使 `env` 里有 `DB_*`（如导入的本地 `.env`）也不会覆盖宿主注入的连接，配置保留、回落共享库。`dbScope` 始终由 env 推导，与启动注入的连接一致；独享库若带 `DB_TABLE_PREFIX`（与其它系统共用库）只认该前缀的表 |
| 共享库表前缀 | 启动时注入 `DB_TABLE_PREFIX=t_{appName}_` 并由系统写回应用 env（接口不返回、不可修改）；子应用 sequelize 须读取该变量建表 |
| 表归属 | `options.ownedTables`；共享库启动就绪后按前缀自动认领，亦可 `sync-owned` 扫描；运维仅限归属表 |
| 变量声明 | 子应用在 `server/env.schema.json` 声明所需变量（标准 JSON Schema，必填放顶层 `required`，敏感值 `writeOnly`）；上传缺失即拒绝，启动前（deploy / start / restart / 恢复）按它校验最终变量；`GET .../app/env/schema` 列出需要用户填写的变量，隐藏 `PORT`、托管库 `DB_*`、系统变量等应用中心注入的键 |

#### SQL 迁移

对齐 `@kne/fastify-sequelize`：在子应用 `server/{sqlPath}/*.sql` 执行，并用表 `_fs_sql_migrations` 记录已执行文件名。默认 `migrateBeforeStart=false`（可由子应用自身 `RUN_SQL_ON_SYNC` 等机制处理）；开启后部署时在启动前预跑。

### 主要特性

| 特性 | 说明 |
|------|------|
| 版本上传 | Zip Slip 防护、条目数/体积上限、解压丢弃任意层级 `node_modules`、Fullstack 包格式校验、server 生产依赖安装 |
| 短部署 | `deploy` / `start` / `restart` 立即返回 `deploying`，后台按 PM2 真实状态 + healthCheck 写回 `running`/`error`/`stopped` |
| 部署进度 | `deploy` 按「准备部署包 → 校验环境变量 → SQL 迁移 → 启动进程 → 等待就绪」上报阶段，经 `GET .../app/deploy/stream` SSE 推送（含下载 / 解压 / 安装依赖等子阶段） |
| 部署记录 | 每次部署（含父应用启动时补回部署目录）落库：状态 `running`/`success`/`failed`、阶段事件、部署日志（依赖安装输出、就绪失败时进程 `err.log` 末尾）；父应用重启后未结束的标为中断；`GET .../app/deploy/list`、`.../app/deploy/detail` 查询 |
| 生命周期 | `start` / `stop` / `restart` / `remove`；父应用重启后异步 `syncAllStatuses` 对齐 PM2 |
| 双通道访问 | 自定义域名透明反代 + `/app/{name}` 剥前缀反代 |
| 日志 | PM2 落盘 + 历史分页（`beforeLine` 上滚、每页最多 100 行）+ SSE（含回放行与心跳） |
| 日志切分与归档 | 按大小（`logMaxSize`）与按天（`logTimezone` 零点，默认 +08:00）切分；归档 gzip、按数量/天数清理；接口可列出、分页读取、下载（单个或多选打包 zip）、删除归档；返回的行时间前缀换算到 `logTimezone` |
| 负载监控 | 每 5 秒采样 PM2 进程指标（CPU、内存、运行时长、重启次数）与网关请求指标（QPS、每分钟请求数、平均 RT / P95 / P99、5xx 错误率、上游异常、并发）；内存保留最近 10 分钟，SSE 连接先回放历史再实时推送 |
| 鉴权 | `createAuthenticate` 可注入；默认尝试 `fastify.account.authenticate.admin` |
| 数据运维 | 归属表浏览、行 CRUD、只读 query SQL、导出 zip、cleanup（无权限返回 SQL） |

### 使用方法

#### 基本注册

```js
// 宿主须先注册 fastify-sequelize（插件依赖名：fastify-sequelize）
const Fastify = require('fastify');
const fastify = Fastify();

await fastify.register(require('@kne/fastify-sequelize'), {
  db: { dialect: 'sqlite', storage: './data.sqlite' }
});

await fastify.register(require('@kne/fastify-app-manager'), {
  appsRoot: './managed-apps',
  passthroughEnvKeys: ['DB_DIALECT', 'DB_HOST'],
  createAuthenticate: () => [fastify.account.authenticate.admin]
});

await fastify.sequelize.sync();
await fastify.listen({ port: 3000 });
```

#### 典型运维流

1. `POST .../app/create` 创建应用（拿到分配端口与 `pathUrl`）
2. `POST .../app/version/upload` multipart 上传 zip（`name` + `version` + `file`）
3. `POST .../app/deploy` 传入 `name` + `versionId`（或 `version`）
4. 打开 `GET .../app/logs/stream?name=` 观察启动日志
5. 浏览器访问 `/app/{name}/` 或绑定域名

#### 包格式要求

解压后（或单层顶层目录内）须包含：

| 路径 | 要求 |
|------|------|
| `package.json` | 根包描述 |
| `server/package.json` | 服务端依赖 |
| `server/index.js` | PM2 入口 |
| `server/env.schema.json` | 环境变量声明（必需）；规范见 API 文档「环境变量 schema」 |
| `build/` | 已构建前端；含 `index.html` / `entry.html` / `entry-prod.html` 之一 |
| `server/sql/*.sql` | 可选；存在则 `hasMigration=true` |

> **边界**：仅单机；TLS、HTTP/2、WebSocket 升级由外部 nginx/宿主处理。磁盘配额、多机调度不在本插件范围。
