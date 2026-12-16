# fastify-app-manager

### 描述

Fastify 单机应用市场插件：版本上传、PM2 托管、路径/域名反代与日志 SSE

### 关键词

fastify, pm2, app-manager, marketplace, reverse-proxy, gateway, sse, deployment, kne

### 安装

```shell
npm i --save @kne/fastify-app-manager
```

### 概述

#### 项目概述

`@kne/fastify-app-manager` 是面向可信团队内部的 **单机应用市场** Fastify 插件：上传 Fullstack Biz App 的 zip 版本、由 PM2 拉起独立 Node 进程、按分配端口反代访问，并提供管理 API、文件日志与 SSE 实时推送。kne 宿主可另引 `@kne/fastify-app-manager/host`（`createKneHostOptions`）生成租户/权限/文件等默认钩子，租户上下文走 `@kne/fastify-kv-cache`。

适用场景：内网/堡垒机上的业务应用集中托管；不负责多机编排、硬磁盘配额或 WebSocket 升级。

> **关键设计**：子应用前端通过部署时注入的 `runtimePublicUrl` / `runtimeApiUrl` 感知对外前缀；网关对路径模式剥前缀反代，并改写 Location / Cookie / 文本 body 兜底（JS 脚本不改写，避免与 runtimeApiUrl 重复拼前缀）。Scheme B（子进程挂 `APP_BASE_PATH`）已弃用。
>
> **存储隔离**：同时注入 `window.__LOCAL_STORAGE_PREFIX="<应用名>"`，`@kne/local-storage`（≥0.1.2，`@kne/token-storage` 底层依赖）读到后自动给 key 加 `<应用名>:` 前缀，避免同源挂载的子应用与宿主、其它子应用互相覆盖登录 token 等本地存储。

#### 核心架构与流程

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

##### 部署时序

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

#### 核心概念详解

##### 应用与版本

| 概念 | 说明 |
|------|------|
| **App** | 元信息、分配端口、env、pm2Config、状态机；落盘目录 `appsRoot/{name}` |
| **AppVersion** | 一次 zip 上传产物；`artifactPath` 为解压目录（有 `fileId` 的版本只在当前部署时常驻磁盘），SQL 脚本存于 `migrationFiles`；部署时按 id 或 version 选择 |
| **端口池** | 默认 `4000–7999`，创建时分配未占用端口；`PORT` 强制写入子进程 env |

##### 状态机

| 状态 | 说明 | 典型流转 |
|------|------|----------|
| `idle` | 已创建、未部署 | → `deploying` |
| `deploying` | 正在拉起 / 健康检查中 | → `running` / `error` |
| `running` | 健康检查通过 | → `stopped` / `deploying`（重启） |
| `stopped` | 已 stop | → `deploying`（start） |
| `error` | 启动失败或健康检查超时 | → `deploying`（重新部署/start） |

##### 路径注入与网关

| 模式 | 注入的 runtime* | 网关行为 |
|------|-----------------|----------|
| 未绑定 domain | `/app/{name}` | 剥前缀 + Location/Cookie/body 改写 |
| 已绑定 domain | `/` | Host 匹配后透明反代，不剥前缀 |

> **注意**：axios 等对绝对路径 `/api` 会忽略 `baseURL` 的 path 段。子应用前端应使用 Router `basename`，并对以 `/` 开头的请求补上 `runtimeApiUrl` 前缀。

##### 环境变量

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

##### SQL 迁移

对齐 `@kne/fastify-sequelize`：在子应用 `server/{sqlPath}/*.sql` 执行，并用表 `_fs_sql_migrations` 记录已执行文件名。默认 `migrateBeforeStart=false`（可由子应用自身 `RUN_SQL_ON_SYNC` 等机制处理）；开启后部署时在启动前预跑。

#### 主要特性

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

#### 使用方法

##### 基本注册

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

##### 典型运维流

1. `POST .../app/create` 创建应用（拿到分配端口与 `pathUrl`）
2. `POST .../app/version/upload` multipart 上传 zip（`name` + `version` + `file`）
3. `POST .../app/deploy` 传入 `name` + `versionId`（或 `version`）
4. 打开 `GET .../app/logs/stream?name=` 观察启动日志
5. 浏览器访问 `/app/{name}/` 或绑定域名

##### 包格式要求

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


### 示例

### API

#### 配置项

| 属性名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| `name` | string | 否 | `'appManager'` | 命名空间；挂载为 `fastify[name]` |
| `prefix` | string | 否 | `'/api/v1/app-manager'` | 管理 API 前缀 |
| `dbTableNamePrefix` | string | 否 | `'t_app_manager_'` | Sequelize 表名前缀 |
| `appsRoot` | string | 否 | `cwd/managed-apps` | 应用落盘根目录 |
| `hostName` | string | 否 | `cwd` 的 `package.json` 的 `name` | 宿主名，拼进 PM2 进程名 `app-manager__{hostName}__{name}`，多个宿主共用 PM2 时避免同名应用互相覆盖。不传时取 `cwd` 下 `package.json` 的 `name`（不读上一级：Docker 部署通常只拷 `server/`），宿主须把 `server/package.json` 的 `name` 写成宿主名（勿用 `server`）；`@` 去掉、`/` 等字符换成 `-`。启动时库里旧规则的进程名会改成新名，旧进程仅在其工作目录位于该应用目录下时删除 |
| `portMin` | number | 否 | `4000` | 端口池下限（含） |
| `portMax` | number | 否 | `7999` | 端口池上限（含） |
| `pathPrefix` | string | 否 | `'/app'` | 路径访问前缀（无尾斜杠亦可） |
| `passthroughEnvKeys` | array | 否 | `[]` | 允许注入子进程的宿主 env 键名 |
| `pwaIconPrefix` | string | 否 | `'/api/v1/static/file-id'` | PWA manifest 图标地址前缀（应用 `icon` 为文件 id 时拼接） |
| `secretEnvKeyPattern` | RegExp | 否 | `/(SECRET\|PASSWORD\|TOKEN\|KEY\|PRIVATE)/i` | 按键名正则脱敏；与显式 `secretEnvKeys` 取并集 |
| `systemEnvKeys` | array | 否 | `[]` | 宿主维护的系统变量键名，与内置 `DB_TABLE_PREFIX` 合并：接口不返回，create / save / saveEnv 不可新增、修改或删除 |
| `resolveSystemEnv` | function | 否 | `null` | `async ({ app, version, serverDir, upstreamUrl }) => env \| null`（`upstreamUrl` 为子应用进程地址 `http://{upstreamHost}:{port}`），每次启动进程（deploy / start / restart / 恢复）前调用；返回值覆盖应用变量注入子进程，值为 `null` / `undefined` 的键忽略，属于 `systemEnvKeys` 的键持久化到 `app.env` |
| `onAppRemoved` | function | 否 | `null` | `async ({ app }) => void`，应用删除成功后调用，`app` 为删除前快照（含 `env`）；数据清理未完成而未删除时不调用，钩子报错只记 warn 日志 |
| `getOpenApiToken` | function | 否 | `null` | `async app => accessToken`，签发读取子应用 `/open-api.json` 的服务令牌；未配置时 `GET .../app/open-api` 返回 400。接 OIDC 时传 `appOidc.getOpenApiToken` |
| `issueUserAccessToken` | function | 否 | `null` | `async ({ app, userId, tenantId }) => accessToken`，以登录用户身份签发子应用令牌；未配置时 `POST .../app/open-api/token` 返回 400。接 OIDC 时传 `appOidc.issueUserAccessToken` |
| `resolveVersionFile` | function | 否 | `null` | `async ({ fileId, name, version, request }) => Buffer`，版本上传传 `fileId`（而非 multipart 文件）时调用，返回 zip 内容；未配置时传 `fileId` 返回 400。版本记录保存 `fileId`；这类版本只在当前部署时常驻磁盘，部署非当前版本或启动时当前版本目录缺失会再次调用以重建 |
| `saveIconFile` | function | 否 | `null` | `async ({ buffer, filename, mimetype }) => fileId`，两处共用：① 凭 installKey 关联外部应用（`POST .../app/link/import`）且未传 `icon` 时，从远程站点抓取 favicon / apple-touch-icon / manifest 图标并保存，写入应用 `icon`；② 菜单懒拉取时，把相对路径菜单 icon 落到宿主 file-manager。宿主默认实现按内容 md5 复用已有 `file_record`，避免每次同步重复插入。未配置则不抓取/不缓存菜单 icon；失败只记告警 |
| `resolveFileUrl` | function | 否 | `null` | `async (fileId) => string`，把 `saveIconFile` 返回的文件 id 解析为**同源**静态 URL（推荐 `/api/v1/static/file-id/{id}?filename=...`，勿返回 OSS 绝对链）。与 `saveIconFile` 一起配置时，菜单相对路径 icon 会改写进 menuSnapshot，SVG 另写 `iconSvg`（规范化内联 SVG）供前端跟侧栏主题色；缺任一则菜单 icon 仍走 `/app/{name}/...` 网关回源 |
| `menuIconTimeoutMs` | number | 否 | `5000` | 拉取菜单相对路径 icon 的超时（毫秒） |
| （宿主接入 `@kne/fastify-oidc`） | — | — | — | 关联外部应用激活或同步时，远程 `@kne/fastify-app-runtime` 回传 `tenantSyncUri`（远程为新版 fastify-oidc 的 standalone 应用）则把该应用以 `tenantMode: 'independent'`、`permissionRoot: true` 登记进 `fastify.oidc.services.app`：开通判断与权限去前缀按顶层 `<name>`，宿主租户变更推送给远程，远程把宿主租户同步为只读托管租户、镜像宿主用户；删除应用时（`appOidc.onAppRemoved`）标记移除该登记。已配对的关联应用在应用中心列表里的 `openUrl` 与 `entries[].url` 带 `oidc_iss={本平台 issuer}`，远程据此用本平台账号登录 |
| `filterCenterApps` | function | 否 | `null` | `async ({ apps, request }) => apps`，登录用户的应用中心列表（`GET .../app/center/list`）返回前调用，宿主可据 `request` 裁剪（如按租户已开通权限隐藏被关闭的应用），返回保留的应用数组；返回非数组则不裁剪。公开列表（`center/public-list`）无登录态，不调用 |
| `filterCenterMenus` | function | 否 | `null` | `async ({ menus, app, request }) => menus`，登录用户菜单列表（`GET .../app/center/menus`）按应用逐个调用，宿主可据 `request` 做用户级裁剪（如按权限码 `menu.permissionCode` 隐藏菜单），返回保留的菜单数组；返回非数组则不裁剪；裁空的应用不出现 |
| `canUseApp` | function | 否 | `null` | `async ({ app, request }) => boolean \| { tenantId }`，签发应用访问令牌（`POST .../app/center/token`）前的把关钩子：返回 falsy 拒绝（403），返回 `{ tenantId }` 则以该租户签发；**未配置时该接口返回 400**，不信任请求体里的租户；网关换令牌（`gatewayTokenExchange`）同样经它把关 |
| `gatewayTokenExchange` | boolean | 否 | `true` | 网关 `/app/{name}` 收到宿主登录令牌（经 `createUserAuthenticate` 校验通过、`aud` 不是该应用）时，经 `canUseApp` 把关后用 `issueUserAccessToken` 换成该应用的用户令牌再转发（每次请求都经 `canUseApp` 把关并现签，不缓存：子应用可能因权限变更吊销已签发的令牌）；拒绝时 403 且不转发宿主令牌。需同时配置 `canUseApp` 与 `issueUserAccessToken`；`false` 关闭 |
| `linkRecheckIntervalMs` | number | 否 | `15000` | linked 应用健康检查失败（`status=error`）后，访问网关、应用中心列表、左菜单与管理端列表时按需复查（`/ready` 与权限同步）的最小间隔；子应用重启恢复后不必等定时同步或打开详情 |
| `getTenantId` | function | 否 | `null` | `async ({ request }) => string \| null`，当前请求所属租户 id，用于按租户保存应用展示方式；不传则所有用户共用一份设置 |
| `canManageDisplay` | function | 否 | `null` | `async ({ request, tenantId }) => boolean`，是否允许管理指定租户的应用展示方式（应由超级管理员放行，不应对普通租户放行）；仅在请求传了 `tenantId` 且返回 truthy 时可读写该租户的设置，**未配置时写入返回 403** |
| `defaultDisplayMode` | string | 否 | `center` | 插件级默认展示方式：`center` 应用中心 \| `menu` 左菜单；仅对声明了菜单且租户未设置、应用也未设置 `defaultDisplayMode` 时生效；没有菜单的应用只能在应用中心 |
| `defaultAppDb` | object | 否 | `appsRoot/_shared/apps-data.sqlite` | 托管应用默认库（须与宿主主库分离） |
| `dbQueryMaxRows` | number | 否 | `500` | 只读 query 与表分页的最大行数。`SELECT`/`WITH` 用子查询 `LIMIT` 在数据库侧截断；`perPage` 不超过该值 |
| `dbQueryTimeoutMs` | number | 否 | `15000` | 上述查询的超时（毫秒）。PostgreSQL 在同一事务里 `SET LOCAL statement_timeout`，MySQL 用 `MAX_EXECUTION_TIME`；超时返回 408。SQLite 驱动不能取消语句，超时后停止等待 |
| `pm2Defaults` | object | 否 | 见下表 | 全局 PM2 默认；可被应用 `pm2Config` 覆盖 |
| `createAuthenticate` | function | 否 | 见说明 | 返回 `onRequest` 钩子数组；默认 `fastify.account.authenticate.user` + `admin` |
| `createUserAuthenticate` | function | 否 | 见说明 | 应用中心等普通用户接口的 `onRequest` 钩子数组；默认尝试 `fastify.account.authenticate.user` |
| `enableGroup` | boolean | 否 | `true` | 是否在插件内部注册 `@kne/fastify-group` 提供应用分类接口；宿主已有分组服务时可设为 `false` |
| `groupName` | string | 否 | `'appManagerGroup'` | 内部分组插件的命名空间（`fastify[groupName]`），与宿主自己注册的 `group` 区分 |
| `groupDbTableNamePrefix` | string | 否 | `'t_'` | 分组表前缀，表名为前缀 + `snakeCase(groupName + 'Tag')`，默认 `t_app_manager_group_tag` |
| `upstreamHost` | string | 否 | `'127.0.0.1'` | 子应用进程监听地址：网关转发、WebSocket、就绪探测、端口探测与 `resolveSystemEnv` 的 `upstreamUrl` 共用 |
| `healthCheckPath` | string | 否 | `'/'` | 部署后就绪探测路径 |
| `healthCheckTimeoutMs` | number | 否 | `30000` | 探测总超时（毫秒） |
| `healthCheckIntervalMs` | number | 否 | `1000` | 探测轮询间隔（毫秒） |
| `maxZipSize` | number | 否 | `209715200` | zip 最大字节（200MB）；上传接口按此值读取 multipart，不受宿主已注册 multipart 的限制影响 |
| `maxZipEntries` | number | 否 | `20000` | zip 最大条目数（不含被丢弃的 `node_modules` 条目） |
| `npmInstallTimeoutMs` | number | 否 | `600000` | `server` 目录 `npm install` 超时 |
| `deployRecordKeep` | number | 否 | `20` | 每个应用保留的部署记录条数 |
| `deployLogMaxLines` | number | 否 | `2000` | 单次部署日志最多保留行数（超出丢弃最早的） |
| `deployErrorLogTailLines` | number | 否 | `50` | 就绪失败时附加到部署日志的进程 `err.log` 末尾行数 |
| `sseReplayLines` | number | 否 | `100` | SSE 连接时回放最近行数 |
| `sseHeartbeatMs` | number | 否 | `15000` | SSE 心跳间隔 |
| `logMaxSize` | number | 否 | `52428800` | 单日志文件上限（50MB），达到即切分；`0` 关闭按大小切分 |
| `logTimezone` | string | 否 | `'+08:00'` | 日志时区：固定偏移（`'+08:00'`、`'-05:30'`）或 IANA 名称（`'Asia/Shanghai'`）；非法值注册时抛错 |
| `logRotateDaily` | boolean | 否 | `true` | 按天切分（按 `logTimezone` 的零点） |
| `logRotateIntervalMs` | number | 否 | `60000` | 切分检查间隔（毫秒）；`0` 关闭定时切分 |
| `logRetentionMaxFiles` | number | 否 | `10` | 每个 stream 最多保留的归档数；`0` 不限 |
| `logRetentionDays` | number | 否 | `30` | 归档最长保留天数（按文件修改时间）；`0` 不限 |
| `logCompress` | boolean | 否 | `true` | 归档 gzip 压缩为 `.log.gz` |
| `loadSampleIntervalMs` | number | 否 | `5000` | 负载采样间隔（毫秒）：PM2 进程指标 + 网关请求指标；`0` 关闭采样 |
| `loadHistoryMinutes` | number | 否 | `10` | 每个应用在内存中保留的负载历史时长（分钟），SSE 连接时回放 |
| `logRetentionMaxRows` | number | 否 | `10000` | 预留：日志行保留上限 |
| `sqlPath` | string | 否 | `'sql'` | 相对 `server/` 的 SQL 目录名 |
| `migrateBeforeStart` | boolean | 否 | `false` | 为 true 且版本含迁移时，启动前执行 SQL |

##### pm2Defaults 默认值

| 键 | 默认值 |
|----|--------|
| `exec_mode` | `'fork'` |
| `instances` | `1` |
| `autorestart` | `true` |
| `max_memory_restart` | `'512M'` |
| `max_restarts` | `10` |
| `min_uptime` | `'5s'` |
| `kill_timeout` | `5000` |
| `merge_logs` | `true` |

应用级 `pm2Config` 仅允许覆盖：`exec_mode`、`instances`、`autorestart`、`max_memory_restart`、`max_restarts`、`min_uptime`、`kill_timeout`、`merge_logs`。

> **关键设计**：`createAuthenticate` 默认实现在存在 `fastify.account.authenticate.admin` 时返回 `[user, admin]`（admin 依赖 user 先写入 `request.userInfo`），否则返回空数组（便于本地无 account 插件时调试）。生产环境应显式传入鉴权。
>
> **query token**：`createAuthenticate` / `createUserAuthenticate` 返回非空数组时，会在最前面自动加一个钩子：请求没有 `Authorization` 头而 query 带 `token` 时，转成 `Bearer {token}`（日志 SSE、原生导航下载无法带请求头）。宿主无需自行处理。
>
> **重复注册**：宿主已注册 `@fastify/multipart` 或 `@fastify/reply-from` 时（如 `@kne/fastify-file-manager` 会注册 multipart），本插件不再重复注册。

> **依赖**：插件 `dependencies: ['fastify-sequelize']`，须先 `register('@kne/fastify-sequelize')` 再注册本插件，并在业务侧调用 `fastify.sequelize.sync()`。

#### HTTP 接口

以下路径均相对于配置的 `prefix`（默认 `/api/v1/app-manager`）。除特别说明外，均需 `createAuthenticate` 返回的 `onRequest` 钩子。读操作用 GET，写操作用 POST。

##### POST `{prefix}/app/create`

创建应用并分配端口、初始化落盘目录与空日志文件。

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| name | string | 是 | - | slug：`^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$` |
| label | string | 是 | - | 展示名（默认名称，没有对应语言的多语言名称时显示） |
| labelI18n | object | 否 | - | 多语言展示名，如 `{ "zh-CN": "订单", "en-US": "Orders" }`，应用中心默认支持中英文；语言码须形如 `zh-CN` / `en-US`，名称最长 100 字符，否则 400；值为空的语言被丢弃 |
| domain | string / null | 否 | - | 绑定 Host（唯一）；冲突返回 409；空值存为 `null` |
| icon | string | 否 | - | 图标 |
| description | string | 否 | - | 描述 |
| category | object / string | 否 | - | 应用分类（应用中心分组用），写入 `options.category`；推荐传 fastify-group 分组对象，对象只保留 `{ code, name }`，字符串原样保存 |
| isPublic | boolean | 否 | `true` | 是否在公开应用中心展示，写入 `options.isPublic`；未设置视为公开 |
| entries | array | 否 | `[]` | 应用入口 `[{ label, path, showInCenter }]`，写入 `options.entries`；`path` 相对应用根（缺前导 `/` 自动补），缺 `label` 或 `path` 的项丢弃，同 `path` 只保留第一项；`showInCenter` 为是否开放给前台（默认 `true`），为 `false` 时应用中心列表与 PWA 不返回该入口，管理端仍可见 |
| env | object | 否 | `{}` | 应用自有环境变量 |
| pm2Config | object | 否 | `{}` | PM2 覆盖项 |
| options | object | 否 | `{}` | 扩展字段；可含 `secretEnvKeys: string[]` 显式密钥键名 |

返回脱敏后的应用对象（含 `port`、`pathUrl`、`category`、`entries`（每项附 `url` = 挂载前缀 + `path`）、`passthroughEnvKeys`、`secretEnvKeys`、`status: 'idle'` 等）。

##### POST `{prefix}/app/save`

更新元信息。不可通过此接口改 `name` / `port` / `rootPath` / `pm2Name` / `status` / `currentVersionId`。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| label / domain / icon / description / env / pm2Config / options | - | 否 | 传入的字段才更新；`env` 按 patch 语义合并；`domain` 传 `null` / `''` 解绑域名（存为 `null`） |
| labelI18n | object / null | 否 | 整体替换多语言展示名（规则同创建）；传 `null` / `{}` 清除；不传不影响已有名称 |
| category | object / string / null | 否 | 合并写入 `options.category`（对象只保留 `{ code, name }`），不影响 `options` 其它键；传空值清除分类 |
| isPublic | boolean | 否 | 合并写入 `options.isPublic`，不影响 `options` 其它键 |
| entries | array / null | 否 | 整体替换 `options.entries`（规则同创建），不影响 `options` 其它键；传 `[]` / `null` 清空入口 |

##### POST `{prefix}/app/save-env`

仅合并环境变量；可选更新显式密钥键列表。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| env | object | 是 | patch：`null` 删键；secret 键值为 `********` 时保持原值；`PORT` 与 `systemEnvKeys` 中的键忽略 |
| secretEnvKeys | array | 否 | 新增的显式密钥键名，与原列表合并写入 `options.secretEnvKeys`（仅保留仍存在于 env 的键）。密钥类型不可撤销，只有删除该变量才会移出列表 |

> **关键设计**：密钥判定 = 键名匹配 `secretEnvKeyPattern` **或** 出现在 `options.secretEnvKeys`。响应顶层 `secretEnvKeys` 为二者并集，便于管理端把普通变量标成密钥而不改键名。

##### GET `{prefix}/app/env/schema`

按版本的 `server/env.schema.json` 列出需要用户填写的环境变量，供环境变量管理页针对性补充。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| versionId | string | 否 | 默认取当前版本，没有则取最新上传的版本 |

返回：

```json
{
  "name": "demo",
  "versionId": "354173577374729216",
  "version": "1.0.0",
  "hasSchema": true,
  "valid": false,
  "declared": [
    {
      "key": "API_TOKEN",
      "type": "string",
      "required": true,
      "default": null,
      "description": "接口令牌",
      "enum": null,
      "secret": true,
      "configured": false,
      "value": null,
      "error": "必填，未配置"
    }
  ],
  "others": [{ "key": "EXTRA", "secret": false, "value": "x" }]
}
```

- `declared`：schema `properties` 中的变量；`secret` 来自 `writeOnly: true` 或密钥判定；`value` 为当前值（密钥掩码）；`error` 为按当前配置校验的结果。
- `others`：已配置但 schema 未声明的变量。
- 两者都**不含应用中心注入的变量**（见 `services.app.listInjectedEnvKeys`）：`PORT`、`DB_TABLE_PREFIX`、`systemEnvKeys`、`passthroughEnvKeys`、托管库连接 `DB_DIALECT` / `DB_HOST` / `DB_PORT` / `DB_DATABASE` / `DB_USERNAME` / `DB_PASSWORD` / `DB_STORAGE` 与 `DB_DEDICATED`（自有库在数据页签配置），以及最近一次启动时 `resolveSystemEnv` 返回的键（记录在 `options.injectedEnvKeys`）。注入的变量照常参与启动前校验。
- 版本没有 schema 时 `hasSchema=false`、`declared=[]`，该版本无法部署。

##### GET `{prefix}/app/open-api`

运行中应用的 OpenAPI 文档：用 `getOpenApiToken` 签发的服务令牌请求子应用 `http://{upstreamHost}:{port}/open-api.json`，原样返回 JSON。

##### GET `{prefix}/app/open-api/federate`

将子应用 OpenAPI 的 `paths` 改写为宿主网关路径 `/app/{name}{原 path}`，并给 operation 打上 `x-app-name` 与 tag `应用:{name}`。宿主启动后 `fastify.mcp.injectOpenApi(doc)` 合并进 MCP 可见文档，管理台开启后再经 `call_api` inject 打网关。

Query：`name`（必填）。

##### POST `{prefix}/app/open-api/federate-all`

对全部 `running` 应用执行联邦；单项失败记入 `errors`。返回 `{ apps: [{ name, document }], errors, document }`，其中 `document` 为合并全部成功 `paths` 的总文档。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |

应用未运行、未配置 `getOpenApiToken`、子应用未开启 `/open-api.json`（需 `@kne/fastify-app-runtime` >=0.1.1）或拒绝服务令牌（需 >=0.1.2）时返回 400，其它上游错误返回 502。

##### POST `{prefix}/app/open-api/token`

以当前登录用户（`request.userInfo.id`）身份调用 `issueUserAccessToken` 签发访问该应用接口的令牌，供管理端在线调试：前端带 `Authorization: Bearer {token}` 经网关 `{pathPrefix}/{name}` 请求子应用，子应用看到的是该用户本人。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| tenantId | string | 否 | 接口依赖租户时传入 |

返回 `{ token, expiresAt }`，`expiresAt` 取自令牌 `exp`（非 JWT 时为 `null`）。应用未运行或未配置 `issueUserAccessToken` 时返回 400。

##### GET `{prefix}/app/open-api/records`

应用的接口调试记录或用例，按应用共享（不区分用户），不要求应用运行。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| type | string | 是 | `history` 调用记录（按创建时间倒序）/ `case` 接口用例（按创建时间正序） |
| operationKey | string | 否 | 只取该接口的记录（如按接口分页加载用例） |
| keyword | string | 否 | 按方法、地址、标题、用例名模糊搜索，不区分大小写 |
| offset | integer | 否 | 跳过条数，默认 0；下拉加载时传已加载条数，新增 / 删除记录后也不会重复或漏取 |
| limit | integer | 否 | 每次条数（1–100），不传返回全部 |

返回 `{ pageData, totalCount }`，`pageData` 为记录原文。

##### GET `{prefix}/app/open-api/records/count`

按接口统计记录数，参数 `name`、`type`，返回 `{ [operationKey]: count }`（如接口树上的用例数量）。

##### POST `{prefix}/app/open-api/records/save`

按 `records[].id` 新增或覆盖记录，保存人记为当前登录用户；调用记录超过 1000 条时删除最旧的。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| type | string | 是 | `history` 调用记录 / `case` 接口用例 |
| records | array | 是 | 记录原文，每条须带 `id`，原样保存（如 PostCat `OpenApiView` 的调用记录、用例） |

##### POST `{prefix}/app/open-api/records/remove`

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| type | string | 是 | `history` / `case` |
| ids | string[] | 否 | 要删除的记录 id |
| all | boolean | 否 | 为 `true` 时清空该应用该类型的全部记录（忽略 `ids`） |

删除应用时一并删除其调试记录与用例。

##### 数据运维与表生命周期

解析后的应用库：应用 `env` 的 `DB_*` 优先，否则注入 `defaultAppDb`。共享库（未自配 `DB_*`）仅能操作 `options.ownedTables`。

> **关键设计**：共享库启动时注入 `DB_TABLE_PREFIX=t_{appName}_`，由系统写回应用 env 并维护：所有返回 env 的接口都不包含该键，`save` / `save-env` / `create` 传入的该键（含 `null` 删除）一律忽略。子应用若使用 `@kne/fastify-sequelize@>=4.0.4`，存在该环境变量时默认 `forcePrefix`，连接上所有模型（含 account/message/tenant）表名必须以该前缀开头，无法被 `addModels({ prefix })` 覆盖。就绪后按该前缀自动认领表。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `{prefix}/app/db/tables` | 归属表 + 列/主键摘要；`scope=all` 仅独享库 |
| POST | `{prefix}/app/db/tables/register` | 登记 `ownedTables`（`mode`: `union`/`replace`） |
| POST | `{prefix}/app/db/tables/sync-owned` | 扫描库表并登记归属（共享库优先领取本应用前缀表；无前缀命中时再领取未被其它应用占用的表） |
| POST | `{prefix}/app/db/tables/unregister` | 取消登记 |
| GET | `{prefix}/app/db/rows` | 分页行；`perPage` 不超过 `dbQueryMaxRows`；`filter` 为 JSON（等值或 `{ $gte,$lte,$gt,$lt }` 范围）；`keyword` 在字符串列上 OR LIKE；`sort` 为 JSON `[{ name, sort: ASC\|DESC }]` |
| GET | `{prefix}/app/db/row` | 按 `id` 或 `pk` JSON 查一行 |
| POST | `{prefix}/app/db/row/save` | 按主键 upsert；可选 `autoGenerate`（主键字段 → boolean）空值时用宿主 `sequelize.generateId` 雪花填充 |
| POST | `{prefix}/app/db/row/remove` | 按主键删除 |
| POST | `{prefix}/app/db/row/restore` | 按主键恢复软删除（清空 deleted_at） |
| POST | `{prefix}/app/db/query` | **只读** SQL（`SELECT`/`WITH`/`EXPLAIN`/`SHOW`/`DESCRIBE`/`PRAGMA`）；共享库须能解析出全部基表（含逗号连接、子查询、`UNION ALL TABLE`），且每张都已归属，解析不了则 400。`SELECT`/`WITH` 在数据库侧 `LIMIT`（默认 `dbQueryMaxRows`），超时 `dbQueryTimeoutMs` |
| POST | `{prefix}/app/db/export` | 导出归属表为 zip（`mode=file` 仅独享 sqlite） |
| POST | `{prefix}/app/db/cleanup` | `DROP` 归属表；失败项进入 `sql[]`，`manualRequired` |

##### POST `{prefix}/app/remove`

删除应用。默认先导出再清理所属表；清理不完整则默认**不删**元数据。

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| name | string | 是 | - | 应用 slug |
| exportBeforeRemove | boolean | 否 | `true` | 删除前导出 |
| cleanupData | boolean | 否 | `true` | 删除前 cleanup |
| allowRemoveIfCleanupIncomplete | boolean | 否 | `false` | 允许在 `manualRequired` 时仍删管控侧 |
| force | boolean | 否 | `false` | 跳过导出 |
| removeSqliteFile | boolean | 否 | `false` | 独享 sqlite 清理成功后删除文件 |

##### POST `{prefix}/app/version/upload`

`multipart/form-data` 上传 zip；或 JSON 传 `fileId`，由 `resolveVersionFile` 读取宿主文件（如文件管理中已上传的 zip）。

| 字段名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| file | file | 否 | zip 二进制（字段名任意 file part）；与 `fileId` 二选一，同时存在时以 `file` 为准 |
| fileId | string | 否 | 宿主文件 id，交给 `resolveVersionFile` 读取；与 `file` 二选一 |
| name | string | 是 | 应用 slug（须已 create） |
| version | string | 是 | 版本号；同应用内唯一 |
| label | string | 否 | 版本说明 |

成功返回 `appVersion` 记录（含 `artifactPath`、`hasMigration`、`hasEnvSchema`、`fileId`、`sqlFiles` 等）。包中 `server/{sqlPath}/*.sql` 的内容与 `server/env.schema.json` 写入版本记录（数据库）；缺少 `server/env.schema.json` 或其不符合规范的包直接拒绝（400）。传 `fileId` 时只解压校验、不装依赖，也不保留版本目录（部署时再从宿主文件解压）；multipart 上传无处重建，解压并 `npm install` 后保留目录。包在临时目录处理完才写入版本表，上传中或失败的包不会出现在版本列表；包非法或 npm 失败时清理临时目录并返回 400。版本号已存在返回 409；同版本号仅残留软删除记录时会先彻底清除再写入。

##### GET `{prefix}/app/version/list`

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| name | string | 是 | - | 应用 slug |
| perPage | number | 否 | `20` | 每页条数 |
| currentPage | number | 否 | `1` | 页码 |

返回：

```json
{
  "pageData": [
    {
      "id": "...",
      "appName": "demo",
      "version": "1.0.0",
      "hasMigration": true,
      "sqlFiles": ["001_init.sql"]
    }
  ],
  "totalCount": 1
}
```

`hasMigration` 为 true 时额外附带 `sqlFiles` 列表。

##### GET `{prefix}/app/version/download`

下载版本部署包，文件名 `{name}-{version}.zip`。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| versionId | string | 是 | 版本 id；不属于该应用返回 404 |

版本有 `fileId` 且配置了 `resolveVersionFile` 时返回原始 zip；否则（或读取失败时）由版本目录流式打包，排除部署时生成的 `server/node_modules` 与 `server/build`。版本目录也不存在时返回 404。

##### POST `{prefix}/app/deploy`

选择版本部署。同一应用同时只能有一个部署：已有部署未结束（含就绪检查阶段）时返回 409，不影响进行中的部署。版本目录不在磁盘时先经 `resolveVersionFile` 取回 zip 解压并 `npm install`（耗时，取不回返回 400 且不改应用状态），再以数据库中的 SQL 覆盖目录内 `.sql`；接着按版本的 `env.schema.json` 校验最终环境变量（含注入的变量），版本没有 schema 或变量不合规时返回 400，且不切换版本、不执行迁移、不启动进程；随后立即返回 `deploying`，后台做健康检查。进程启动后删除该应用其它有 `fileId` 的版本目录（只保留当前版本）。

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| name | string | 是 | - | 应用 slug |
| versionId | string | 否 | - | 版本主键；与 `version` 二选一 |
| version | string | 否 | - | 版本号 |
| runMigration | boolean | 否 | `true` | false 时向 app.env 写入 `RUN_SQL_ON_SYNC=false`；预跑 SQL 仍受 `migrateBeforeStart` 约束 |
| migrations | array | 否 | - | `[{ name, action }]` 逐个指定**待执行**脚本的处理方式；未列出的按 `execute`。仅在 `runMigration` 且 `migrateBeforeStart` 时生效 |
| progressId | string | 否 | 随机 UUID | 进度标识；前端先用它连 `GET .../app/deploy/stream` 再发起部署，可收到完整进度 |

`migrations[].action`：

| 值 | 行为 |
|----|------|
| `execute` | 执行脚本并写入 `_fs_sql_migrations` |
| `skip` | 不执行，只写入执行记录（之后部署和子应用 sync 都不会再执行） |
| `hold` | 本次不执行也不记账，保持待执行；子应用若启用 `@kne/fastify-sequelize` 的 `runSqlOnSync`，启动时仍可能执行 |

返回示例：

```json
{
  "name": "demo",
  "status": "deploying",
  "versionId": "354173577374729216",
  "progressId": "c0a8...",
  "port": 4001,
  "pathUrl": "/app/demo/",
  "domain": null
}
```

##### GET `{prefix}/app/deploy/stream`

SSE 部署进度。连接时先推送 `snapshot`（该次部署已有事件，便于断线重连；内存中没有时从部署记录回放，`deploy` 为该部署记录含最近 `sseReplayLines` 行日志，无记录为 `null`），之后每个阶段变化推送 `progress`，每行部署日志推送 `log`（`{ progressId, line }`）。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| progressId | string | 否 | 只推送该次部署的事件；不传则推送该应用所有部署事件 |

阶段（`steps`，依次推进）：

| step | 说明 | `detail`（`status=running` 时） |
|------|------|------|
| `package` | 准备版本目录 | `reuse` 目录已在磁盘 / `download` 取回 zip / `extract` 解压 / `install` 安装依赖 |
| `env` | 按 `env.schema.json` 校验环境变量；失败时 `message` 列出每个不合规的键与原因 | - |
| `migrate` | 预跑 SQL 迁移；未开启 `runMigration`、`migrateBeforeStart` 或版本无脚本时为 `skipped` | - |
| `start` | PM2 拉起进程 | - |
| `ready` | 健康检查；通过为 `done`，否则 `error`（`message` 为原因，如 `health check timeout`） | - |

`status`：`running` / `done` / `skipped` / `error`。任一阶段 `error` 即部署失败；`ready` 为 `done` / `error` 时部署结束，前端可断开连接。

```text
event: snapshot
data: {"steps":["package","env","migrate","start","ready"],"events":[],"deploy":null}

event: progress
data: {"progressId":"p-1","step":"package","status":"running","detail":"download","message":null,"at":"2026-10-10T10:00:00.000Z"}

event: progress
data: {"progressId":"p-1","step":"ready","status":"done","detail":null,"message":null,"at":"2026-10-10T10:00:05.000Z"}
```

##### 部署记录

每次部署（含父应用启动时补回部署目录，`source: 'restore'`；需补回的应用启动时即全部登记，排队中的也带 `deployment`）都会落库，每个应用保留最近 `deployRecordKeep` 条。父应用重启时，未结束的记录标为 `failed`（`message: deploy interrupted: app manager restarted`）。应用详情返回 `deployment`（进行中的部署，无则 `null`）与 `lastDeployment`（最近一次部署记录摘要）。

| 方法 | 路径 | 参数 | 说明 |
|------|------|------|------|
| GET | `{prefix}/app/deploy/list` | `name`, `perPage?`, `currentPage?` | 部署记录分页（不含日志与事件），按开始时间倒序 |
| GET | `{prefix}/app/deploy/detail` | `name`, `progressId?`, `logLines?` | 部署记录详情；`progressId` 为空取最近一次；`logLines` 只取最后 N 行（`0` 全部） |

部署记录字段：

| 字段 | 说明 |
|------|------|
| `progressId` / `versionId` / `version` | 部署标识与版本 |
| `source` | `deploy` 手动部署 / `restore` 启动时补回部署目录 |
| `status` | `running` / `success` / `failed` |
| `step` / `message` | 最后到达的阶段 / 失败原因 |
| `startedAt` / `finishedAt` | 起止时间 |
| `events` | 阶段事件（仅详情） |
| `log` / `logTotalLines` | 部署日志：各阶段结果、依赖安装输出、就绪失败时进程 `err.log` 末尾（仅详情） |

##### 版本迁移脚本管理

管理某版本的 `.sql` 文件。脚本内容存于版本记录（数据库），版本目录不在磁盘时也可查看和编辑；目录在磁盘上（当前版本）时同步写入 `server/{migrationPath}`，部署时以数据库为准覆盖。执行状态读写应用库的 `_fs_sql_migrations`（与 `@kne/fastify-sequelize` 共用，按文件名记账；共享库中不同应用的同名脚本会互相影响）。文件名须匹配 `[A-Za-z0-9_-.]+\.sql`。

| 方法 | 路径 | 参数 | 说明 |
|------|------|------|------|
| GET | `{prefix}/app/version/migration/list` | `name`, `versionId` | 脚本列表：`name`、`size`、`updatedAt`、`executed`、`executedAt`；另返回 `migrateBeforeStart`，库连接失败时 `dbError` 有值且 `executed` 为 null |
| GET | `{prefix}/app/version/migration/content` | `name`, `versionId`, `file` | 返回 `{ name, content }` |
| POST | `{prefix}/app/version/migration/save` | `name`, `versionId`, `file`, `content` | 新增或覆盖脚本文件，并同步版本 `hasMigration` |
| POST | `{prefix}/app/version/migration/remove` | `name`, `versionId`, `file` | 删除脚本文件（不改执行记录），并同步 `hasMigration` |
| POST | `{prefix}/app/version/migration/action` | `name`, `versionId`, `file`, `action` | `execute` 立即执行并记账（执行后按表差异合并归属表）；`mark` 只记账；`unmark` 删除执行记录 |

##### GET `{prefix}/app/list`

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| filter.status | string | 否 | - | 按状态过滤 |
| filter.keyword | string | 否 | - | 匹配 name / label（LIKE） |
| perPage | number | 否 | `20` | 每页条数 |
| currentPage | number | 否 | `1` | 页码 |

返回 `{ pageData, totalCount }`，元素均为脱敏后的应用对象。

##### 应用分类 `{prefix}/group/*`

`enableGroup` 不为 `false` 时，插件内部注册 `@kne/fastify-group`，接口与其一致：`GET group/list`、`GET group/group-list`、`GET group/detail`、`POST group/save`、`POST group/remove`。应用分类使用 `type: 'app'`。

- 读接口（`list` / `group-list` / `detail`）**无需登录**，未登录的公开应用中心也能显示分类名称
- 写接口（`save` / `remove`）使用 `createAuthenticate` 鉴权

##### GET `{prefix}/app/center/list`

应用中心列表，使用 `createUserAuthenticate` 鉴权（普通登录用户可访问）。仅返回 `status: 'running'` 的应用，且只含公开字段（不含 env、端口、路径等）。

```json
{
  "pageData": [
    {
      "name": "demo",
      "label": "Demo",
      "labelI18n": { "zh-CN": "演示", "en-US": "Demo" },
      "icon": "file-id",
      "description": "d",
      "category": { "code": "tools", "name": "工具" },
      "isPublic": true,
      "pathUrl": "/app/demo/",
      "entries": [
        { "label": "PC", "path": "/", "showInCenter": true, "url": "/app/demo/" },
        { "label": "移动端", "path": "/mobile", "showInCenter": true, "url": "/app/demo/mobile" }
      ],
      "deployment": null
    }
  ],
  "totalCount": 1
}
```

`entries` 只含 `showInCenter` 不为 `false` 的入口。

`labelI18n` 是应用名称各语言的合并结果，仅配置过的应用才有，前端按用户当前语言取 `labelI18n[语言]`，没有则显示 `label`。来源优先级（逐语言覆盖）：当前租户配置（`app/center/display-settings/save`，仅登录列表）> 应用中心配置（`app/create` / `app/save` 的 `labelI18n`）> 子应用声明（`menus.json` 顶层 `labelI18n`，随菜单快照同步）。公开列表（`center/public-list`）无租户，只含后两层。

`deployment`：部署或启动补回部署目录进行中时为 `{ source: 'deploy' | 'restore' }`，此时应用暂不可访问；否则为 `null`。

##### GET `{prefix}/app/center/menus`

声明了菜单的应用及其菜单树，使用 `createUserAuthenticate` 鉴权。只含通过 `filterCenterApps`、且当前租户设置为「左菜单」展示的应用（见 `app/center/display-settings`），并按 `filterCenterMenus` 做用户级裁剪；没有声明菜单或菜单被裁空的应用不出现。

**应用挂了沿用缓存**：应用状态为 `running` 或 `error`（挂了）且曾经就绪过（`options.menuSnapshot` 有记录）时都会返回，每个应用带 `status`。挂了的应用不再去拉取菜单快照，菜单沿用上一次的快照（权限树同理，已存在宿主库里，不依赖子应用在线）；入口保留，用户进入页面时由前端调用 `app/center/status` 异步检测，不正常再切换到错误状态。首次部署就失败、从未就绪过的 `error` 应用与 `stopped` 应用不出现。

菜单由子应用的 `GET /open-menus.json`（`@kne/fastify-app-runtime`，源文件 `server/menus.json`）声明，顶层可选 `labelI18n`（如 `{ "zh-CN": "订单", "en-US": "Orders" }`）声明子应用自己的多语言名称；每个应用的 `labelI18n` 为租户、应用中心、子应用声明三层合并后的结果，规则见 `app/center/list`；linked 应用经 App Ops `GET /app-ops/menus` 读取。应用就绪（含启动补回）与 linked 同步时拉取并写入 `options.menuSnapshot`；从未拉取或上次失败/未声明已超过 5 分钟时，请求会懒拉取一次。拉取或校验失败时保留上一份可用 manifest，快照 `status` 为 `error`。

```json
{
  "pageData": [
    {
      "name": "orders",
      "label": "订单系统",
      "icon": "file-id",
      "kind": "managed",
      "integration": "remote",
      "baseUrl": "/app/orders",
      "version": "1.2.0",
      "remote": { "name": "orders", "preset": "ComponentPreset", "url": "/app/orders" },
      "apiHost": "/app/orders",
      "menus": [
        { "key": "orders", "fullKey": "orders", "label": "订单", "permission": "orders:view", "permissionCode": "orders:orders:view", "component": "OrderList" },
        {
          "key": "report",
          "fullKey": "report",
          "label": "报表",
          "children": [{ "key": "sales", "fullKey": "report/sales", "label": "销售", "permissionCode": "orders:report:sales:view", "permission": "report:sales:view", "component": "SalesReport" }]
        }
      ]
    }
  ],
  "totalCount": 1
}
```

manifest 规则：

| 字段 | 说明 |
|------|------|
| `integration` | `remote`（远程组件，默认当存在 `remote` 时）/ `iframe` / `blank`；缺省且无 `remote` 为 `iframe` |
| `remote.name` | 联邦容器名，**必须等于应用 name**；`apiHost` 一律为 `/app/{name}`（接口经网关同源转发并换令牌，linked 应用再转到其 `apiBaseUrl`） |
| `remote.url` / `remote.version` | **清单里不用声明**（声明了也会被忽略）。托管应用：`url` 取 `/app/{name}`，`version` 取当前部署版本；linked 应用：拉取菜单快照时读取其前端站点（`baseUrl`）的 `GET /remote-module-config.json`，取其 `url`（http(s) 绝对地址）与 `version`（联邦容器名 `{name}_{version}`）。线上由 `@kne/fastify-app-runtime` 提供（内容来自构建产物），本地 `craco start` 由 `@kne/modules-dev` 提供。接口不存在或内容不合法时，快照为 error 并给出原因 |
| `menus` | 最多两级，同级 `key` 唯一（`[a-z0-9-]`）；叶子菜单 remote 需 `component`，iframe / blank 需 `path`；有 `children` 的节点不能带 `component` / `path` |
| `permission` | 子应用权限树内的相对码；返回时附加 `permissionCode = {应用 name}:{permission}`，缺省表示开通应用即可见 |
| `menus[].icon` | 可选，原样透传给宿主。约定：含 `/` 或 `.` 视为图片地址（相对地址按 `remote.url` / `baseUrl` 解析，推荐单色 SVG，宿主用 mask 按菜单激活态着色，跨域时需 CORS 放行）；否则视为 iconfont type；子菜单未声明时沿用父级，均未声明用宿主默认图标 |

`version` 为当前部署版本号（linked 应用为其 `/remote-module-config.json` 的 `version`），宿主据此判断是否需要重载 `remoteEntry.js`。

##### GET `{prefix}/app/center/display-settings`

当前租户可见的应用及其展示方式（运行中，或挂了但曾经就绪过，带 `status`），使用 `createUserAuthenticate` 鉴权。默认读取当前登录租户（由 `getTenantId` 决定）；传 `tenantId` 查询参数且 `canManageDisplay` 放行时（超级管理员的租户详情页），读取该租户的设置并列出全部此类应用。

```json
{
  "pageData": [
    { "name": "orders", "label": "订单系统", "kind": "managed", "labelI18n": { "en-US": "Orders" }, "defaultLabelI18n": { "zh-CN": "订单", "en-US": "Orders (default)" }, "supportsMenu": true, "menuCount": 2, "displayMode": "menu", "configured": true, "menuStatus": "ok", "menuError": null },
    { "name": "plain", "label": "无菜单", "labelI18n": {}, "defaultLabelI18n": {}, "kind": "managed", "supportsMenu": false, "menuCount": 0, "displayMode": "center", "configured": false, "menuStatus": "none", "menuError": null }
  ],
  "totalCount": 2
}
```

`displayMode` 为生效值：没有可展示菜单的应用恒为 `center`；声明了菜单时优先级为 **租户设置 > 应用 `defaultDisplayMode` > 插件 `defaultDisplayMode`**（`configured: false` 表示租户未显式设置）。设置为 `menu` 的应用出现在 `app/center/menus` 并从 `app/center/list` 隐藏，设置为 `center` 反之。响应另含应用级 `defaultDisplayMode`（未设置为 `null`）。`labelI18n` 是该租户为应用配置的多语言名称（没有配置为 `{}`），`defaultLabelI18n` 是不含租户配置的默认多语言名称（应用中心配置覆盖子应用声明，没有为 `{}`），租户编辑名称时可作占位参考；`label` 始终是应用本身的默认名称。

##### POST `{prefix}/app/center/display-settings/save`

修改某租户某应用的展示方式与多语言名称。使用 `createUserAuthenticate` 鉴权，请求体须带 `tenantId`，并须 `canManageDisplay({ tenantId })` 放行（未配置或返回 falsy 为 403；缺少 `tenantId` 为 400）。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug；不存在或当前租户不可见 404 |
| displayMode | string | 否 | `center` 或 `menu`；应用没有声明可展示菜单时设为 `menu` 返回 400 |
| labelI18n | object | 否 | 该租户下该应用的多语言名称，如 `{ "en-US": "Orders" }`；整体替换，值为空的语言被移除，传 `{}` 清除。语言码须形如 `zh-CN` / `en-US`，名称最长 100 字符，否则 400 |

`displayMode` 与 `labelI18n` 至少传一项，只更新传入的项（只传 `labelI18n` 不会把展示方式记为「已设置」）。按 `(tenantId, appName)` 保存到 `appTenantDisplay` 表；删除应用时一并清理。返回 `{ name, displayMode, labelI18n }`，`displayMode` 未设置过为 `null`。

租户配置的名称与应用中心配置、子应用声明合并后，随 `app/center/list` 与 `app/center/menus` 的每个应用以 `labelI18n` 下发（仅配置过的应用才有，且只含当前登录租户的配置）：前端按用户当前语言取 `labelI18n[语言]`，没有则显示 `label`。服务端不按请求语言替换 `label`，这样用户切换语言时无需重新请求列表。语言范围由调用方决定，通常取租户的 `supportLanguage`。

##### GET `{prefix}/app/center/status`

检测应用当前是否可用，供嵌入组件进入页面后异步调用，使用 `createUserAuthenticate` 鉴权。同样经 `canUseApp` 把关（未配置 400，返回 falsy 403，应用不存在 404）。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug（query） |

返回 `{ name, status, healthy, message }`：`status` 不是 `running` 时直接 `healthy: false`，`message` 取应用的状态说明；`running` 时再实际探测一次（托管应用请求 `http://{upstreamHost}:{port}{healthCheckPath}`，状态码 200–499 视为可达；关联应用请求远程 `/ready`，非 2xx 或回了 HTML 视为不可达），超时 3 秒，进程已死但状态还没同步过来的情况也能识别。探测不会改动应用的 `status`，状态仍由原有的进程对账与关联应用定时同步维护。

##### POST `{prefix}/app/center/token`

以当前登录用户身份签发访问应用接口的令牌，供 iframe / 新窗口等需要应用自有令牌的场景使用。远程组件嵌入时直接用宿主登录令牌请求 `/app/{name}/api`，由网关换令牌（`gatewayTokenExchange`），不必调用本接口。使用 `createUserAuthenticate` 鉴权。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug；不存在 404，非运行中 400 |

流程：`canUseApp`（必须配置，返回 falsy 为 403）→ `issueUserAccessToken({ app, userId, tenantId })`。`tenantId` 只取自 `canUseApp` 返回的 `{ tenantId }`，请求体里不接受。返回 `{ token, expiresAt }`，`expiresAt` 取自令牌 `exp`。令牌只应放在前端内存，到期前重新申请。

##### GET `{prefix}/app/center/public-list`

公开应用中心列表，**无需登录**。返回结构同 `app/center/list`，仅包含运行中且 `isPublic` 不为 `false` 的应用。

##### GET `{prefix}/app/center/webmanifest`

公开应用的 PWA manifest，**无需登录**，`Content-Type: application/manifest+json`。由 `@kne/pwa-document` 的 `buildWebManifest` 生成。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | 是 | 应用名；不在公开列表中时 404 |
| `path` | string | 否 | 应用入口路径（主入口或 `entries[].path`）；不匹配时回落到第一个入口 |

##### GET `{prefix}/app/detail`

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |

返回脱敏后的应用对象，另带 `deployment`：最近一次部署尚未结束（未出错、就绪阶段未完成）时为 `{ progressId, versionId, version, source, startedAt, step, detail }`（`source`：`deploy` 手动部署 / `restore` 启动补回，补回排队中 `step` 为 `null`），否则为 `null`。准备部署包阶段应用仍是旧的 `status` 与 `currentVersionId`，用它判断哪个版本正在部署。`app/list` 的每个元素同样带该字段。

详情另带 `pm2Defaults`：宿主生效的全局 PM2 默认（即插件选项 `pm2Defaults`），供管理端展示应用 `pm2Config` 未覆盖项的实际取值。

##### POST `{prefix}/app/start` | `stop` | `restart` | `remove`

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |

| 动作 | 行为摘要 |
|------|----------|
| start | 需已有 `currentVersionId`；先按 `env.schema.json` 校验环境变量，不通过返回 400 且不改状态；拉起进程并后台健康检查 |
| stop | PM2 stop，状态 `stopped` |
| restart | 先校验环境变量（不通过返回 400，正在运行的进程不受影响），再停止并重新 startProcess |
| remove | 删 PM2 进程、版本记录、落盘目录与 App 行 |

##### GET `{prefix}/app/logs`

读取日志文件尾部分页（较新页在前）。`perPage` 上限 100。停止实时后前端可用 `beforeLine` 向上滚动加载更早日志。传 `file` 时读取指定归档（含 `.log.gz`），否则读当前 `stream` 文件。

| 参数名 | 类型 | 必填 | 默认值 | 说明 |
|--------|------|------|--------|------|
| name | string | 是 | - | 应用 slug |
| stream | string | 否 | `'out'` | `out` / `err` |
| file | string | 否 | - | 日志文件名（来自 `logs/files`）；优先于 `stream`；非法名返回 400，不存在返回 404 |
| perPage | number | 否 | `100` | 每页行数（最大 100） |
| currentPage | number | 否 | `1` | 页码（1=最新一页；与 `beforeLine` 二选一） |
| beforeLine | number | 否 | - | 取行号 `< beforeLine` 的尾部至多 `perPage` 行（上滚历史） |

返回（行首 PM2 时间前缀已换算到 `logTimezone`）：

```json
{
  "pageData": [{ "line": 12, "content": "2026-10-08T18:30:00: ..." }],
  "totalCount": 12,
  "hasMore": true
}
```

##### GET `{prefix}/app/logs/files`

列出应用 `logs/` 下的当前文件与归档，当前文件在前，归档按修改时间倒序。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |

返回：

```json
{
  "pageData": [
    { "fileName": "out.log", "stream": "out", "size": 1024, "compressed": false, "current": true, "mtime": "2026-10-08T18:30:00+08:00" },
    { "fileName": "out-20261007-000012.log.gz", "stream": "out", "size": 20480, "compressed": true, "current": false, "mtime": "2026-10-08T00:00:40+08:00" }
  ],
  "totalCount": 2
}
```

##### GET `{prefix}/app/logs/download`

流式下载日志文件，`Content-Disposition: attachment; filename="{name}-{file}"`；`.gz` 为 `application/gzip`，其余为 `text/plain`。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| file | string | 是 | 日志文件名 |

> **注意**：下载内容为磁盘原始文件，行首时间前缀是 PM2 守护进程所在服务器的时区，未做 `logTimezone` 换算。

> **大文件**：服务端按 `stat` 时的大小设置 `Content-Length` 并流式输出，正在追加的当前日志只下载到请求时刻的长度。前端应使用浏览器原生下载（`<a href>` 导航，鉴权 token 走 query，与 SSE 一致），不要 `fetch` 后转 Blob，以免整个文件读进内存。

##### GET `{prefix}/app/logs/download-zip`

将多个日志文件流式打包为一个 zip 下载，`Content-Disposition: attachment; filename="{name}-logs-{YYYYMMDD-HHmmss}.zip"`（时间戳按 `logTimezone`）。`.gz` 归档原样存入（不二次压缩），其余文件 deflate 压缩；当前日志只打包到请求时刻的长度。响应为 chunked，无 `Content-Length`。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| files | string[] | 是 | 日志文件名，query 中重复传参：`files=a&files=b`；1～100 个，重复项去重 |

任一文件名非法返回 400，不存在返回 404。前端同样用原生 `<a href>` 下载，token 走 query。

##### POST `{prefix}/app/logs/remove`

删除选中的日志归档。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| files | array | 是 | 归档文件名列表（至少 1 个）；含当前文件 `out.log` / `err.log` 或非法名时整体返回 400 |

返回 `{ "removed": ["out-20261007-000012.log.gz"] }`（已不存在的文件不计入）。

##### GET `{prefix}/app/logs/stream`

SSE 实时日志。连接时先回放最近 `sseReplayLines` 行，再订阅 `log:{name}`。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |
| stream | string | 否 | 限定 `out` / `err`；省略则推送全部 |

> **运维**：反向代理须关闭缓冲（如 nginx `X-Accel-Buffering: no` 已由服务端设置；仍需 `proxy_buffering off`）。

事件示例：

```text
event: log
data: {"appName":"demo","stream":"out","content":"2026-10-08T18:30:00: ...","line":1,"loggedAt":"2026-10-08T18:30:00+08:00"}
```

实时事件的 `content` 前缀与 `loggedAt` 均按 `logTimezone` 输出；`line` 取当前文件行数，PM2 落盘略晚于 bus 时可能偏小 1 行。

##### GET `{prefix}/app/load`

应用当前负载与内存中的最近历史（最多 `loadHistoryMinutes` 分钟，旧在前）。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug；不存在返回 404 |

返回：

```json
{
  "intervalMs": 5000,
  "current": { "name": "demo", "ts": 1791456603533, "sampledAt": "2026-10-08T18:50:03+08:00", "status": "online", "cpu": 7.5, "memory": 52428800, "instances": 1, "pids": [4321], "uptime": 65061, "restarts": 2, "requests": { "qps": 0.8, "rpm": 48, "avgRt": 14, "p95": 18, "p99": 18, "errorRate": 0.25, "errors5xx": 1, "upstreamErrors": 0, "concurrency": 0, "peakConcurrency": 1 } },
  "pageData": []
}
```

样本字段：

| 字段 | 说明 |
|------|------|
| `ts` / `sampledAt` | 采样时间：毫秒时间戳 / 按 `logTimezone` 的 ISO 字符串 |
| `status` | PM2 状态；任一实例 `online` 即为 `online`；PM2 中无该进程时为 `offline` |
| `cpu` / `memory` | 各实例 CPU% 之和 / RSS 字节之和 |
| `instances` / `pids` | PM2 实例数 / 在线实例 pid |
| `uptime` | 最早在线实例的运行时长（毫秒），不在线为 `0` |
| `restarts` | 各实例 PM2 重启次数之和（累计值） |
| `requests.qps` | 本采样周期请求数 / 周期秒数 |
| `requests.rpm` | 最近 60 秒请求数折算到每分钟 |
| `requests.avgRt` / `p95` / `p99` | 最近 60 秒响应时间（毫秒），无请求时为 `null`；分位数为对数分桶近似（误差约 5%） |
| `requests.errorRate` | 最近 60 秒 5xx 数 / 请求数，无请求时为 `null` |
| `requests.errors5xx` / `upstreamErrors` | 本周期 5xx 次数 / 上游连接失败、超时、重置次数（后者同时计入 5xx） |
| `requests.concurrency` / `peakConcurrency` | 采样时刻在途请求数 / 本周期在途峰值 |

##### GET `{prefix}/app/load/stream`

SSE 实时负载。连接时先推送一次 `history`，之后每次采样推送 `load`。

| 参数名 | 类型 | 必填 | 说明 |
|--------|------|------|------|
| name | string | 是 | 应用 slug |

```text
event: history
data: {"intervalMs":5000,"pageData":[{...}]}

event: load
data: {"name":"demo","ts":1791456608533,...}
```

#### 程序化 API

命名空间：`fastify[options.name]`（默认 `fastify.appManager`）。

##### services.app

| 方法签名 | 说明 |
|----------|------|
| `create(data)` | 同 create 接口 |
| `save({ name, ... })` | 同 save |
| `saveEnv({ name, env, secretEnvKeys? })` | 同 save-env |
| `list({ filter, perPage, currentPage })` | 列表 |
| `detail({ name })` | 详情（脱敏） |
| `uploadVersion({ name, version, label, zipBuffer, fileId? })` | 上传版本；`fileId` 记入版本记录供后续重建 |
| `resolveVersionPackage({ name, versionId })` | 下载用：返回 `{ fileName, buffer }`（原始 zip）或 `{ fileName, artifactPath, files }`（版本目录内待打包的相对路径） |
| `getMigrationFiles(ver)` | 读取版本 SQL `[{ name, content, updatedAt }]`；旧版本记录为空时从版本目录回填 |
| `saveMigrationFiles(ver, files)` | 写入版本 SQL 并同步 `hasMigration`，版本目录在磁盘上时同步覆盖 `.sql` |
| `pruneVersionArtifacts(app)` | 删除该应用非当前、且有 `fileId` 的版本目录（删前回填 SQL），返回被删版本号 |
| `pruneAllVersionArtifacts()` | 对所有应用执行 `pruneVersionArtifacts` |
| `restoreMissingArtifacts()` | 当前版本目录（`artifactPath/server`）缺失时，按版本 `fileId` 经 `resolveVersionFile` 取回 zip 重建并恢复 `current` 链接（不跑 SQL 迁移）；返回 `[{ name, version, action: 'restored' \| 'skipped' \| 'failed', reason? }]`，无 `fileId` 的记 `skipped` |
| `listVersions({ name, perPage, currentPage })` | 版本列表 |
| `deploy({ name, versionId, version, runMigration, migrations?, progressId? })` | 部署；同一应用已有部署未结束时 409；版本目录缺失时先从宿主文件重建，启动后清理其它版本目录；立即 `deploying`，后台 `syncRealStatus`；各阶段进度写入 `getDeployProgress()` |
| `getDeployProgress()` | 部署进度中心：`emitter`（事件名 `deploy:{name}`、日志 `deploy-log:{name}`）、`snapshot(name)` 返回最近一次部署 `{ progressId, status, events, ... }`、`active(name)` 进行中的部署 |
| `deployList({ name, perPage?, currentPage? })` | 同 `GET .../app/deploy/list` |
| `deployDetail({ name, progressId?, logLines? })` | 同 `GET .../app/deploy/detail` |
| `lastDeployment(name)` | 最近一次部署记录摘要（无日志），无记录为 `null` |
| `markInterruptedDeploys()` | 把库里仍 `running`、但本进程未在跟踪的部署记录标为 `failed`（启动时自动调用），返回条数 |
| `waitDeployProgress({ name, progressId, timeoutMs? })` | 等到该次部署出错或 `ready` 结束（默认超时 120000ms），返回 `{ progressId, ok, timedOut, events }`；供 MCP 等同步调用方使用 |
| `getEnvDeclaration({ name, versionId? })` | 同 `GET .../app/env/schema` |
| `listInjectedEnvKeys(app)` | 应用中心注入（或在其它页签维护）的变量名 `Set`，环境变量声明中不展示 |
| `start` / `stop` / `restart` | 生命周期；`start`/`restart` 立即 `deploying`，后台按 PM2+health 写回真实状态 |
| `syncStatus({ name, recoverIfMissing? })` | 同步单个应用真实状态并返回公开对象 |
| `syncAllStatuses({ recoverIfMissing?, excludeIds? })` | 批量同步（父应用启动 reconcile 使用）；`excludeIds` 中的应用跳过 |
| `listMissingArtifacts()` | 列出当前版本目录（`artifactPath/server`）缺失的应用：`[{ app, ver }]` |
| `restoreArtifact({ app, ver })` | 补回单个应用的当前版本目录，返回同 `restoreMissingArtifacts` 的单项 |
| `remove({ name, exportBeforeRemove?, cleanupData?, ... })` | 删除；默认可导出+清理所属表 |
| `logs({ name, stream, file?, perPage, currentPage, beforeLine? })` | 读当前日志或指定归档 |
| `logFiles({ name })` | 列出日志文件 |
| `resolveAppLogFile({ name, file })` | 校验并返回 `{ path, fileName, size, compressed }`（下载用） |
| `resolveAppLogFiles({ name, files })` | 批量校验（去重），返回 `{ name, files: [{ path, fileName, size, mtime, compressed }] }`（打包下载用） |
| `removeLogFiles({ name, files })` | 删除归档，返回 `{ removed }` |
| `pwaManifest({ name, path? })` | 同 `GET .../app/center/webmanifest` |
| `resolvePwaEntry(urlPath, { shellEntries?, defaultIcon? })` | 按访问路径在公开应用中匹配 PWA 入口（`@kne/pwa-document` 的 `resolveEntry`），未命中时回落 `shellEntries`；宿主用于在 HTML 中注入 manifest |
| `load({ name })` | 返回 `{ intervalMs, current, pageData }` |
| `getLoadStore()` | 负载环形缓冲：`history(name)` / `latest(name)` / `emitter`（事件 `load:{name}`） |
| `findByHost(host, { running? })` | 网关：按 domain 查找；默认只查 `running`，`running: false` 时不限状态 |
| `findByPathName(name, { running? })` | 网关：按 name 查找；默认只查 `running`，`running: false` 时不限状态 |
| `appendAppLog(appName, stream, content)` | 管理端主动写入：追加到当前日志文件并 emit hub 事件 |
| `emitAppLog(appName, stream, content)` | 只 emit hub 事件（PM2 bus 日志用，不写文件） |
| `readLastLines(name, stream, n)` | SSE 回放用 |
| `getLogHub()` | 获取 EventEmitter |
| `toPublicApp(app)` / `mountPrefix(name)` | 序列化辅助 |

##### services.openApi

| 方法签名 | 说明 |
|----------|------|
| `getDocument({ name })` | 同 `GET .../app/open-api` |
| `getFederatedDocument({ name })` | 同 `GET .../app/open-api/federate` |
| `federateRunning()` | 同 `POST .../app/open-api/federate-all` |
| `rewriteFederatedPaths(spec, { name })` | 纯函数：改写 paths（测试/自定义合并可用） |
| `issueUserToken({ name, userId, tenantId? })` | 同 `POST .../app/open-api/token` |
| `listRecords({ name, type, operationKey?, keyword?, offset?, limit? })` | 同 `GET .../app/open-api/records` |
| `countRecords({ name, type })` | 同 `GET .../app/open-api/records/count` |
| `saveRecords({ name, type, records, userId? })` | 同 `POST .../app/open-api/records/save` |
| `removeRecords({ name, type, ids?, all? })` | 同 `POST .../app/open-api/records/remove` |

##### services.dbops

| 方法签名 | 说明 |
|----------|------|
| `listTables` / `registerTables` / `unregisterTables` | 表归属 |
| `listRows` / `getRow` / `saveRow` / `removeRow` | 行级运维 |
| `runQuery({ name, sql, replacements? })` | 只读 SQL |
| `exportData` / `cleanup` | 导出与清理 |

##### services.migration

| 方法签名 | 说明 |
|----------|------|
| `list({ name, versionId })` | 版本脚本及执行状态 |
| `content({ name, versionId, file })` | 读脚本内容 |
| `save({ name, versionId, file, content })` / `remove({ name, versionId, file })` | 新增覆盖 / 删除脚本文件 |
| `execute` / `mark` / `unmark`（`{ name, versionId, file }`） | 执行并记账 / 只记账 / 删除记录 |
| `action({ name, versionId, file, action })` | 按 `action` 分发到上面三个方法 |

##### services.bootstrap

| 方法签名 | 说明 |
|----------|------|
| `onReady()` | `ensureSchema` 后连接 PM2、挂 log bus、启动日志切分与负载采样定时器，并 **setImmediate** 异步执行 `recoverOnStartup`，以及一次 `rotateLogs` 与一次 `sampleLoad`（不阻塞父应用 ready） |
| `ensureSchema()` | 宿主 `sync()` 不给已有表加列：为老库补齐后续新增列/可空约束（含 `app.kind|labelI18n`、`appTenantDisplay.labelI18n`、`appVersion.fileId|migrationFiles|envSchema`、`appOpenApiRecord.searchText`，并把 `port/rootPath/pm2Name`、`appTenantDisplay.displayMode` 改为可空）；postgres 下将 `name/domain/pm2_name` 唯一约束改为 `WHERE deleted_at IS NULL` 部分唯一索引（软删后可同名重建），可重复执行；插件 `after` 与 `onReady` 都会调用。离线补齐见包内 `sql/host-upgrade-linked-kind.sql`、`sql/host-upgrade-app-soft-delete-unique.sql` |
| `recoverOnStartup()` | 两路并行：部署目录完好的应用立即 `reconcile`；目录缺失的应用逐个 `restoreArtifact`（需重装依赖，较慢），每补完一个即单独 `syncStatus` 并按需拉起；补不回且原为 `running`/`deploying` 的标记 `error`；两路结束后 `pruneAllVersionArtifacts`。返回 `{ reconciled, restored, pruned }` |
| `onClose()` | 停止切分与采样定时器并等待进行中的任务，断开 bus / PM2（由插件 `onClose` 调用） |
| `rotateLogs({ now? })` | 立即执行一轮切分 + 压缩 + 保留清理；返回本轮切分的 `[{ name, stream, fileName, reason }]`，`reason` 为 `size` / `daily` |
| `sampleLoad({ now? })` | 立即采样一轮：每个应用一条样本写入负载缓冲并推送 SSE，返回样本数组；PM2 未连接时返回 `[]` |
| `reconcile({ excludeIds? })` | 调用 `app.syncAllStatuses({ recoverIfMissing: true, excludeIds })`：按 PM2 真实状态写回 DB；`running`/`deploying` 且进程缺失时尝试拉起 |

#### 数据模型

##### app

表名约 `t_app_manager_app`（受 `dbTableNamePrefix` 影响）。

| 属性名 | 类型 | 说明 |
|--------|------|------|
| id | string | 雪花主键 |
| name | string | 应用 slug，唯一 |
| label | string | 展示名 |
| domain | string / null | 绑定 Host，唯一 |
| icon | string / null | 图标 |
| description | string / null | 描述 |
| env | object | 自有环境变量 |
| pm2Config | object | PM2 覆盖 |
| options | object | 扩展字段；`secretEnvKeys` 为显式密钥键名列表，`category` 为应用分类，`isPublic` 为是否公开（未设置视为公开），`entries` 为应用入口 `[{ label, path, showInCenter }]` |
| port | number | 分配端口 |
| status | string | `idle` / `deploying` / `running` / `stopped` / `error` |
| currentVersionId | string / null | 当前部署版本 id |
| rootPath | string | 落盘根路径 |
| pm2Name | string | PM2 进程名 `app-manager__{hostName}__{name}`，唯一 |
| message | string / null | 最近状态说明（如健康检查失败原因） |

索引：`status`、`domain`；`name` / `pm2Name` / `domain` 唯一。

##### appVersion

| 属性名 | 类型 | 说明 |
|--------|------|------|
| id | string | 雪花主键 |
| appName | string | 所属应用 name |
| version | string | 版本号 |
| label | string / null | 版本说明 |
| artifactPath | string | 解压目录 |
| hasMigration | boolean | 是否存在 sql 文件 |
| migrationPath | string | 相对 server 的 sql 目录，默认 `sql` |
| fileId | string / null | 宿主文件 id（经 `fileId` 上传时写入）；版本目录据此按需重建，非当前版本不常驻磁盘 |
| migrationFiles | json / null | SQL 迁移脚本 `[{ name, content, updatedAt }]`，接口不返回（列表只给 `sqlFiles` 文件名） |
| envSchema | json / null | `server/env.schema.json` 内容，接口不返回（列表只给 `hasEnvSchema`）；老版本为空时从版本目录回填 |

唯一约束：`(app_name, version)`。

##### appOpenApiRecord

应用接口调试记录与用例，按应用共享；删除记录为硬删除。

| 属性名 | 类型 | 说明 |
|--------|------|------|
| id | string | 雪花主键 |
| appName | string | 所属应用 name |
| type | string | `history` 调用记录 / `case` 接口用例 |
| recordId | string | 前端生成的记录 id |
| operationKey | string / null | 所属接口 key |
| data | json | 记录原文 |
| searchText | text / null | 搜索文本：小写的方法、地址、标题、用例名，保存时生成 |
| userId | string / null | 最后保存人 |

索引：`(app_name, type)`；唯一约束：`(app_name, type, record_id)`。

#### 机制说明

##### 网关与改写

| 机制 | 说明 |
|------|------|
| 路由优先级 | 管理 API（`prefix`）不进网关；先 domain 匹配，再 path 前缀匹配 |
| 关联应用 | linked 应用转发到 `options.apiBaseUrl`（缺省 `baseUrl`），去掉 `/app/{name}` 前缀；不转发宿主 `Cookie`；WebSocket 同样转到该地址 |
| 状态复查 | linked 应用为 `error` 时先按需复查一次（见 `linkRecheckIntervalMs`），恢复则直接转发，仍失败返回 503 |
| 令牌交换 | 见 `gatewayTokenExchange`：宿主登录令牌换成该应用的用户令牌；已是该应用 `aud` 的令牌、无法识别的令牌原样转发 |
| 应用未运行 | 命中已存在但非 `running` 的应用时返回 503（`Cache-Control: no-store`、`Retry-After`）：浏览器 `GET`/`HEAD` 且 `Accept` 含 `text/html` 返回状态说明页（`deploying` 每 5 秒自动刷新），其余请求返回 JSON `{ statusCode, error, message, appName, appStatus }` |
| 应用不存在 | `/app/{name}` 下找不到应用时返回 404「应用不存在」页（带返回首页）或 JSON（`appStatus: 'missing'`）；`pathPrefix` 之外以及未绑定的域名仍交给宿主路由 |
| Location | 相对路径前缀补上 `/app/{name}` |
| Set-Cookie | `Path=/` 改为 `Path=/app/{name}` |
| Body | 对文本类 Content-Type，将 `"/static/`、`"/api/`、`"/account/` 等前缀改写；有 `content-encoding` 时跳过；JS 脚本与 `text/event-stream`（SSE 不结束的流）原样流式透传 |

##### 应用挂了时的缓存

菜单与权限都是「就绪时拉取、之后读缓存」，子应用挂了不影响租户侧使用它们：

| 数据 | 缓存位置 | 应用挂了时 |
|------|----------|-----------|
| 菜单 | `options.menuSnapshot`（应用就绪与 linked 同步时拉取） | 拉取失败保留上一份可用 manifest；应用不在运行中时不再拉取，`app/center/menus` 与 `app/center/display-settings` 对「挂了但曾经就绪过」的应用继续返回，带 `status` |
| 关联应用权限树 | `options.permissionTree`（同步成功时写入） | 同步失败不覆盖；并用它重新触发 `onPermissionsSynced`，让宿主重启时租户权限源（内存）也能恢复，不因应用挂了丢失权限 |
| 托管应用权限 | 随应用注册写入宿主 OIDC 应用注册表 | 不依赖应用在线 |

进入应用页面时，前端调用 `app/center/status` 异步检测，正常什么都不做，不正常才切换到错误状态。应用中心卡片与公开列表仍只含运行中的应用。

##### 日志切分与归档

```
PM2 守护进程 ──(out_file / error_file)──→ logs/out.log、err.log
      └──(bus log:out / log:err)──→ logHub ──→ SSE
定时器（每 logRotateIntervalMs）
  ↓ size >= logMaxSize 或 跨天（logTimezone）
rename 为 {stream}-{起始时间}.log ──→ pm2 reloadLogs ──→ gzip ──→ 保留清理
```

| 机制 | 说明 |
|------|------|
| 写入者 | 仅 PM2 写日志文件；bus 只推 SSE，不再重复落盘 |
| 切分条件 | 文件非空且 `size >= logMaxSize`，或 `logRotateDaily` 下文件起始日期早于今天（按 `logTimezone`） |
| 起始时间 | 记录在 `logs/.rotate-state.json`，切分后更新为当前时间；缺失时用文件创建时间，不可用则用修改时间 |
| 归档命名 | `{stream}-YYYYMMDD-HHmmss.log[.gz]`，时间为该文件起始时间（`logTimezone`）；重名追加 `-1`、`-2` |
| 不丢日志 | rename 后 PM2 仍写原 inode（即归档），`reloadLogs` 重开新文件后才压缩 |
| 保留 | 每个 stream 按修改时间倒序保留 `logRetentionMaxFiles` 个，且删除超过 `logRetentionDays` 天的归档 |
| 读取 | 当前文件从末尾分块反向读取，行数增量缓存；`.gz` 流式解压按行号区间读取 |

> **时区**：PM2 `time: true` 的行前缀由守护进程按服务器本地时区生成（无偏移，全局共享无法单独设置）。读取接口与 SSE 识别 `YYYY-MM-DDTHH:mm:ss: ` 前缀并换算为 `logTimezone`；磁盘文件与下载内容不改写。换算假设守护进程与宿主进程时区一致。

##### 负载与请求指标

```
网关 proxyToApp ──begin / finish──→ requestMetrics（每应用：在途数 + 当前周期直方图）
定时器（每 loadSampleIntervalMs）
  pm2.list ──汇总同名实例──┐
  requestMetrics.snapshot ─┴→ 样本 ──→ loadStore 环形缓冲 ──→ SSE load:{name}
```

| 机制 | 说明 |
|------|------|
| 进程指标 | 来自 `pm2.list` 的 `monit` 与 `pm2_env`；不随访问量变化，应用不在 PM2 中时推送 `offline` 样本 |
| 统计范围 | 仅经网关反代的请求（域名与 `/app/{name}` 两种）；应用未运行时网关返回的 503/404 状态页、直连 `127.0.0.1:{port}` 的请求（含健康检查）不统计；WebSocket 不经网关 |
| 响应时间 | 网关收到请求到响应发送完毕（或客户端断开），包含应用处理与传输时间 |
| 内存 | 每应用每周期最多约 230 个直方图桶，与请求量无关；历史只在内存，宿主重启后清空 |
| 多进程 | 宿主多进程部署时各进程分别统计，接口只返回当前进程的数据 |
| 异常 | fork 模式下 PM2 不上报应用内异常；以 `upstreamErrors`（连不上 / 超时）与 `errors5xx` 作为网关侧异常指标 |

##### 包校验与安全

| 检查 | 失败行为 |
|------|----------|
| 非 Buffer / 超 `maxZipSize` / 超 `maxZipEntries` | 抛错 |
| 条目含 `..` 或逃出目标目录 | Zip Slip，抛错 |
| 缺根/server package、server/index、build 入口 html | `invalid package` |
| 缺 `server/env.schema.json`、JSON 非法或不符合规范 | `invalid package`（从宿主文件还原老版本目录时不检查，由启动前校验提示） |

部署时会将根 `build/` 复制到 `server/build/`，再对 `server/build` 做 entryHtml 注入。

##### 环境变量 schema（server/env.schema.json）

标准 JSON Schema，子应用 `@fastify/env` 直接 `require` 使用；为兼容 ajv 严格模式只用标准关键字：

- 顶层 `"type": "object"`，必填项写进顶层 `required`（其中的键必须在 `properties` 中声明）。
- `properties.<KEY>` 内用 `type` / `default` / `enum` / `pattern` / `description` / `title`；敏感值标 `"writeOnly": true`（环境变量管理按密钥处理）。不使用 `x-` 等自定义关键字。
- 校验规则与 `@fastify/env` 一致（`coerceTypes`、`useDefaults`）；空字符串视为未配置。

启动前（deploy 的 `env` 阶段、start、restart、宿主重启后的恢复）都会校验，不通过时不启动进程。

```json
{
  "type": "object",
  "required": ["API_TOKEN"],
  "properties": {
    "API_TOKEN": { "type": "string", "writeOnly": true, "description": "接口令牌" },
    "PORT": { "type": "number", "default": 8040, "description": "服务端口（应用中心注入）" }
  }
}
```

##### 环境合并顺序

```
pickHostEnv(passthroughEnvKeys) → app.env → PORT=分配端口（强制） → resolveSystemEnv 返回值（覆盖）
```

API 响应脱敏：`secretEnvKeyPattern` ∪ `options.secretEnvKeys`；明文密钥不回传，顶层 `secretEnvKeys` 只暴露键名。

#### 应用 OIDC 对接（可选）

宿主已注册 `@kne/fastify-oidc` 作为主 IdP、希望子应用统一登录时使用；不传则子应用不注入任何登录相关变量，按各自的登录运行（`@kne/fastify-oidc` 未设置 `AUTH_MODE` 时默认 `standalone`）。`@kne/fastify-oidc` 为可选 peer 依赖，不用 OIDC 的宿主无需安装。

```js
const createAppOidc = require('@kne/fastify-app-manager/oidc');

const appOidc = createAppOidc(fastify, { origin, issuer, serviceAudience });
fastify.register(require('@kne/fastify-app-manager'), {
  systemEnvKeys: appOidc.systemEnvKeys,
  resolveSystemEnv: appOidc.resolveSystemEnv,
  onAppRemoved: appOidc.onAppRemoved,
  // 可选：开启 GET/POST {prefix}/app/open-api（接口文档与在线调试）
  getOpenApiToken: appOidc.getOpenApiToken,
  issueUserAccessToken: appOidc.issueUserAccessToken
});
```

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| origin | string | 是 | - | 宿主对外地址，拼子应用回调地址与 audience |
| issuer | string | 是 | - | 宿主 IdP issuer |
| serviceAudience | string | 是 | - | 子应用服务 client 可访问的宿主资源标识 |
| pathPrefix | string | 否 | `'/app'` | 与 app-manager 的 `pathPrefix` 一致 |
| backchannelLogoutPath | string | 否 | `'/api/oidc/backchannel-logout'` | 子应用登出通知路径，拼在 `upstreamUrl` 之后，直连子应用进程 |

返回 `{ systemEnvKeys, resolveSystemEnv, onAppRemoved, getOpenApiToken, issueUserAccessToken, getServiceToken, signPlatformAssertion, ensureLinkedRegistration, … }`。

| 子应用情况 | 行为 |
|------|------|
| `server/package.json` 未依赖 `@kne/fastify-oidc` | 不登记、不注入 |
| `server/env.schema.json` 声明 `AUTH_MODE` 默认值为 `standalone` | 不登记、不注入，保持自己的登录；之前以 central 启动过的应用注入 `AUTH_MODE=standalone` 覆盖 |
| 其它依赖 `@kne/fastify-oidc` 的应用 | 登记资源服务、前端 client、服务 client，注入 `AUTH_MODE=central` 与 `OIDC_*` |

#### kne 宿主默认钩子（`@kne/fastify-app-manager/host`）

已接 `@kne/fastify-tenant` / `@kne/fastify-account` / `@kne/fastify-file-manager` 的宿主，用本模块生成中心列表裁剪、`canUseApp`、权限源同步、版本/图标文件回调等，避免各平台复制粘贴。

**依赖**：须先注册 `@kne/fastify-kv-cache`（装饰器 `fastify.KVCache`）。租户上下文按 `request.id` 缓存（TTL 60s），不再使用 WeakMap。

```js
const createAppOidc = require('@kne/fastify-app-manager/oidc');
const createKneHostOptions = require('@kne/fastify-app-manager/host');

await fastify.register(require('@kne/fastify-kv-cache'), {
  mode: 'pg', // 或 redis / hybrid
  namespace: 'app-manager',
  syncDB: true,
  pg: { /* … */ }
});

const appOidc = createAppOidc(fastify, { origin, issuer, serviceAudience });
fastify.register(require('@kne/fastify-app-manager'), createKneHostOptions(fastify, {
  oidc: appOidc,
  origin,
  appsRoot,
  portMin: 4100
  // 需要定制时覆盖单个钩子即可，如 canUseApp
}));
```

默认填入：`filterCenterApps` / `filterCenterMenus` / `canUseApp` / `getTenantId` / `canManageDisplay` / `getPermissionRootCodes` / `onPermissionsSynced` / `onPermissionsRemoved` / `resolveVersionFile` / `saveIconFile` / `resolveFileUrl`，以及 `oidc` 摊开的 OIDC 钩子。后传入的同名字段覆盖默认。
