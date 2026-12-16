const fp = require('fastify-plugin');
const path = require('node:path');
const fs = require('fs-extra');
const { assertDefaultAppDbSeparated } = require('./libs/utils/dbIdentity');
const { parseTimezone } = require('./libs/utils/logTime');
const { normalizeHostName, resolveHostName } = require('./libs/utils/hostName');

module.exports = fp(
  async (fastify, options) => {
    const appsRoot = options.appsRoot || path.join(process.cwd(), 'managed-apps');
    options = Object.assign(
      {},
      {
        dbTableNamePrefix: 't_app_manager_',
        name: 'appManager',
        prefix: '/api/v1/app-manager',
        appsRoot,
        portMin: 4000,
        /** 子应用进程监听地址：网关转发、WebSocket、就绪探测、端口探测与 resolveSystemEnv 的 upstreamUrl 共用 */
        upstreamHost: '127.0.0.1',
        portMax: 7999,
        pathPrefix: '/app',
        healthCheckPath: '/',
        healthCheckTimeoutMs: 30000,
        healthCheckIntervalMs: 1000,
        maxZipSize: 200 * 1024 * 1024,
        maxZipEntries: 20000,
        npmInstallTimeoutMs: 10 * 60 * 1000,
        /** 每个应用保留的部署记录条数 */
        deployRecordKeep: 20,
        /** 单次部署日志最多保留的行数（超出丢弃最早的） */
        deployLogMaxLines: 2000,
        /** 就绪失败时附加到部署日志的进程错误日志行数 */
        deployErrorLogTailLines: 50,
        logRetentionMaxRows: 10000,
        sseReplayLines: 100,
        sseHeartbeatMs: 15000,
        logMaxSize: 50 * 1024 * 1024,
        logTimezone: '+08:00',
        logRotateDaily: true,
        logRotateIntervalMs: 60 * 1000,
        logRetentionMaxFiles: 10,
        logRetentionDays: 30,
        logCompress: true,
        loadSampleIntervalMs: 5000,
        loadHistoryMinutes: 10,
        passthroughEnvKeys: [],
        /** 宿主维护的系统变量：接口不返回、不可外部修改，resolveSystemEnv 返回的同名键会持久化 */
        systemEnvKeys: [],
        /** async ({ app, version, serverDir }) => env | null，每次启动进程前调用，返回值覆盖应用变量 */
        resolveSystemEnv: null,
        /** async ({ app }) => void，应用删除成功后调用，app 为删除前快照；报错只记日志 */
        onAppRemoved: null,
        /** async app => accessToken，签发读取子应用 /open-api.json 的服务令牌；不传则 /app/open-api 不可用 */
        getOpenApiToken: null,
        /** async ({ app, userId, tenantId }) => accessToken，以登录用户身份签发子应用令牌；不传则 /app/open-api/token 不可用 */
        issueUserAccessToken: null,
        /**
         * 外部关联（linked）应用：
         * - origin：本平台对外 ORIGIN，须与 installKey.platformOrigin 一致
         * - signPlatformAssertion / ensureLinkedRegistration / getOpsServiceToken：通常来自 createAppOidc 返回值
         * - linkSyncIntervalMs：定时同步权限/健康，0 表示仅启动时同步一次
         */
        origin: null,
        signPlatformAssertion: null,
        ensureLinkedRegistration: null,
        getOpsServiceToken: null,
        /** async ({ app, tree, sourceKey }) => void，权限快照合并后通知宿主（如 tenant.setPermissionSource） */
        onPermissionsSynced: null,
        /** async ({ app, sourceKey }) => void，删除 linked 应用时移除权限源 */
        onPermissionsRemoved: null,
        /** async () => string[]，导入时校验 appName 不与本平台权限顶层码冲突 */
        getPermissionRootCodes: null,
        /** async ({ apps, request }) => apps，登录用户应用中心列表的裁剪钩子（如按租户已开通权限隐藏应用）；返回保留的应用数组 */
        filterCenterApps: null,
        /** async ({ menus, app, request }) => menus，登录用户菜单列表的用户级裁剪钩子（如按权限码隐藏菜单）；返回保留的菜单数组 */
        filterCenterMenus: null,
        /** async ({ app, request }) => boolean | { tenantId }，签发应用访问令牌前的把关钩子；未配置时 POST .../app/center/token 返回 400 */
        canUseApp: null,
        /** 网关 /app/{name} 收到宿主登录令牌时经 canUseApp 把关后换成子应用令牌再转发（需同时配置 canUseApp 与 issueUserAccessToken）；false 关闭 */
        gatewayTokenExchange: true,
        /** async ({ request }) => string | null，当前请求所属租户 id，用于按租户保存应用展示方式；不传则所有用户共用一份设置 */
        getTenantId: null,
        /** async ({ request }) => boolean，是否允许修改当前租户的应用展示方式（如租户管理员）；未配置时 POST .../app/center/display-settings/save 返回 403 */
        canManageDisplay: null,
        /** 租户未设置时应用的默认展示方式：center 应用中心 | menu 左菜单（仅对声明了菜单的应用生效） */
        defaultDisplayMode: 'center',
        linkSyncIntervalMs: 5 * 60 * 1000,
        /** linked 应用健康检查失败后，网关与列表访问时按需复查的最小间隔（毫秒） */
        linkRecheckIntervalMs: 15 * 1000,
        linkProxyTimeoutMs: 15000,
        /** async ({ fileId, name, version, request }) => Buffer，版本上传传 fileId 时读取宿主文件 */
        resolveVersionFile: null,
        /**
         * 菜单相对路径 icon 缓存到宿主 file-manager（与应用图标共用）：
         * - saveIconFile({ buffer, filename, mimetype }) => fileId
         * - resolveFileUrl(fileId) => 同源静态 URL（推荐 /api/v1/static/file-id/{id}?filename=...，勿返回 OSS 绝对链）
         * SVG 会额外写入 menu.iconSvg（sanitize + currentColor），供前端内联跟侧栏色。
         * 未配置时菜单 icon 仍走 /app/{name}/... 网关回源；应用挂了后图标会 503。
         */
        saveIconFile: null,
        resolveFileUrl: null,
        /** 拉取菜单 icon 超时（毫秒） */
        menuIconTimeoutMs: 5000,
        secretEnvKeyPattern: /(SECRET|PASSWORD|TOKEN|KEY|PRIVATE)/i,
        /** 应用图标为文件 id 时，PWA manifest 中图标地址的前缀 */
        pwaIconPrefix: '/api/v1/static/file-id',
        sqlPath: 'sql',
        migrateBeforeStart: false,
        defaultAppDb: {
          dialect: 'sqlite',
          storage: path.join(appsRoot, '_shared', 'apps-data.sqlite'),
          logging: false
        },
        /** 只读 query 与表分页的最大行数；SELECT/WITH 在 SQL 里 LIMIT */
        dbQueryMaxRows: 500,
        /** 上述查询的超时（毫秒）。postgres 用 statement_timeout，mysql 用 MAX_EXECUTION_TIME */
        dbQueryTimeoutMs: 15000,
        /** 宿主 fastify-sequelize 命名连接，用于默认托管库（推荐，复用宿主 pg 等驱动） */
        defaultAppDbConnection: null,
        pm2Defaults: {
          exec_mode: 'fork',
          instances: 1,
          autorestart: true,
          max_memory_restart: '512M',
          max_restarts: 10,
          min_uptime: '5s',
          kill_timeout: 5000,
          merge_logs: true
        },
        // admin 依赖 user 先写入 request.userInfo，不可只挂 authenticate.admin
        createAuthenticate: () => {
          if (fastify.account?.authenticate?.admin) {
            return [fastify.account.authenticate.user, fastify.account.authenticate.admin];
          }
          return [];
        },
        /** 应用分类：插件内部注册 @kne/fastify-group，宿主已有分组服务时可关闭 */
        enableGroup: true,
        groupName: 'appManagerGroup',
        /** 表名 = 前缀 + snakeCase(groupName + Tag)，默认 t_app_manager_group_tag */
        groupDbTableNamePrefix: 't_',
        /** 普通登录用户可访问的接口（应用中心列表） */
        createUserAuthenticate: () => {
          if (fastify.account?.authenticate?.user) {
            return [fastify.account.authenticate.user];
          }
          return [];
        }
      },
      options
    );

    // 多个宿主共用一个 PM2 守护进程时，进程名带宿主名才不会互相覆盖
    options.hostName = options.hostName ? normalizeHostName(options.hostName) : resolveHostName();

    parseTimezone(options.logTimezone);

    if (!options.defaultAppDb) {
      options.defaultAppDb = {
        dialect: 'sqlite',
        storage: path.join(options.appsRoot, '_shared', 'apps-data.sqlite'),
        logging: false
      };
    }

    if (fastify.sequelize?.instance) {
      assertDefaultAppDbSeparated(options.defaultAppDb, fastify.sequelize.instance);
    }

    if (options.defaultAppDb?.dialect === 'sqlite' && options.defaultAppDb.storage) {
      await fs.ensureDir(path.dirname(options.defaultAppDb.storage));
    }

    // 日志 SSE、原生导航下载无法带请求头，token 放在 query 中
    const queryTokenToAuthorization = async request => {
      if (!request.headers.authorization && typeof request.query?.token === 'string' && request.query.token) {
        request.headers.authorization = `Bearer ${request.query.token}`;
      }
    };
    const withQueryToken = createAuthenticate => () => {
      const list = createAuthenticate() || [];
      return list.length ? [queryTokenToAuthorization, ...list] : list;
    };
    options.createAuthenticate = withQueryToken(options.createAuthenticate);
    options.createUserAuthenticate = withQueryToken(options.createUserAuthenticate);

    // 分类读取需对未登录的公开应用中心开放，增删改沿用管理端鉴权
    if (options.enableGroup !== false) {
      await fastify.register(require('@kne/fastify-group'), {
        name: options.groupName,
        prefix: `${options.prefix}/group`,
        dbTableNamePrefix: options.groupDbTableNamePrefix,
        getAuthenticate: type => (type === 'read' ? [] : options.createAuthenticate())
      });
    }

    // 宿主可能已注册（如 fastify-file-manager），重复注册会报错
    if (!fastify.hasDecorator('multipartErrors')) {
      await fastify.register(require('@fastify/multipart'), {
        limits: {
          fileSize: options.maxZipSize
        }
      });
    }

    if (!fastify.hasReplyDecorator('from')) {
      await fastify.register(require('@fastify/reply-from'));
    }

    fastify.register(require('@kne/fastify-namespace'), {
      options,
      name: options.name,
      modules: [
        [
          'models',
          await fastify.sequelize.addModels(path.resolve(__dirname, './libs/models'), {
            prefix: options.dbTableNamePrefix
          })
        ],
        ['services', path.resolve(__dirname, './libs/services')],
        ['controllers', path.resolve(__dirname, './libs/controllers')]
      ]
    });

    // 插件装载完成后立刻补齐老库列（不依赖 onReady）；避免 listen 前/竞态请求打到缺 kind 的表
    fastify.after(async () => {
      try {
        const { services } = fastify[options.name] || {};
        if (services?.bootstrap?.ensureSchema) {
          await services.bootstrap.ensureSchema();
        }
      } catch (e) {
        fastify.log.warn({ err: e }, 'ensure app-manager schema failed (after)');
      }
    });

    fastify.addHook('onReady', async () => {
      const { services } = fastify[options.name];
      await services.bootstrap.onReady();
    });

    fastify.addHook('onClose', async () => {
      const { services } = fastify[options.name];
      await services.bootstrap.onClose();
    });
  },
  {
    name: 'fastify-app-manager',
    dependencies: ['fastify-sequelize']
  }
);
