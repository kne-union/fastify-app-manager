/**
 * kne 宿主默认接线：在已注册 tenant / account / fileManager / KVCache 时，
 * 生成 app-manager 常用钩子，避免每个平台复制 filterCenter* / canUseApp 等逻辑。
 *
 * @example
 * const createAppOidc = require('@kne/fastify-app-manager/oidc');
 * const createKneHostOptions = require('@kne/fastify-app-manager/host');
 * const appOidc = createAppOidc(fastify, { origin, issuer, serviceAudience });
 * fastify.register(require('@kne/fastify-app-manager'), createKneHostOptions(fastify, {
 *   oidc: appOidc,
 *   origin,
 *   appsRoot,
 *   portMin: 4100
 * }));
 */

const crypto = require('node:crypto');

const TENANT_CTX_TTL_SEC = 60;
const TENANT_CTX_PREFIX = 'app-manager:tenant-ctx:';

/** 菜单 / favicon 落盘前按内容 md5 查已有 file_record，避免每次同步重复插入 */
const findExistingFileIdByHash = async (fastify, buffer) => {
  const models = fastify.fileManager?.models;
  if (!models?.fileRecord || !Buffer.isBuffer(buffer) || !buffer.length) {
    return null;
  }
  const hash = crypto.createHash('md5').update(buffer).digest('hex');
  const where = { hash };
  const namespace = fastify.fileManager?.options?.namespace;
  if (namespace) {
    where.namespace = namespace;
  }
  const existing = await models.fileRecord.findOne({
    where,
    order: [['id', 'ASC']]
  });
  return existing?.uuid || null;
};

const flattenOidc = oidc => {
  if (!oidc || typeof oidc !== 'object') {
    return {};
  }
  return {
    signPlatformAssertion: oidc.signPlatformAssertion,
    ensureLinkedRegistration: oidc.ensureLinkedRegistration,
    getOpsServiceToken: oidc.getServiceToken,
    systemEnvKeys: oidc.systemEnvKeys,
    resolveSystemEnv: oidc.resolveSystemEnv,
    onAppRemoved: oidc.onAppRemoved,
    getOpenApiToken: oidc.getOpenApiToken,
    issueUserAccessToken: oidc.issueUserAccessToken
  };
};

const requireKVCache = fastify => {
  if (!fastify.KVCache || typeof fastify.KVCache.get !== 'function' || typeof fastify.KVCache.set !== 'function') {
    throw new Error('@kne/fastify-app-manager/host 需要先注册 @kne/fastify-kv-cache（装饰器 fastify.KVCache）');
  }
  return fastify.KVCache;
};

/**
 * @param {object} fastify
 * @param {object} [options]
 * @param {object} [options.oidc] createAppOidc 返回值，自动摊开 OIDC 钩子
 * @returns {object} 可直接传给 fastify.register(app-manager, …) 的 options（显式字段覆盖默认钩子）
 */
const createKneHostOptions = (fastify, options = {}) => {
  const { oidc, ...rest } = options;

  const resolveTenantContext = async request => {
    const kv = requireKVCache(fastify);
    const cacheKey = `${TENANT_CTX_PREFIX}${request.id}`;
    const cached = await kv.get(cacheKey);
    if (cached && typeof cached === 'object') {
      return cached.empty ? null : cached.ctx || null;
    }

    let ctx = null;
    try {
      await fastify.tenant.authenticate.tenantUser(request);
      const info = request.tenantUserInfo;
      const read = key => (typeof info?.getDataValue === 'function' ? info.getDataValue(key) : info?.[key]);
      if (info?.tenantId) {
        ctx = {
          tenantId: String(info.tenantId),
          permissions: (read('permissions') || []).map(String),
          isAdmin: await fastify.tenant.services.user.resolveIsTenantAdmin({
            tenantId: info.tenantId,
            roleDetails: read('roleDetails'),
            roles: read('roles'),
            currentTenantUserId: info.id
          })
        };
      }
    } catch (e) {
      ctx = null;
    }

    await kv.set(cacheKey, ctx ? { ctx } : { empty: true }, TENANT_CTX_TTL_SEC);
    return ctx;
  };

  const isSuperAdminRequest = async request => {
    try {
      if (!request.userInfo) {
        await fastify.account.authenticate.user(request);
      }
      return !!request.userInfo && (await fastify.account.services.admin.checkIsSuperAdmin(request.userInfo));
    } catch (e) {
      return false;
    }
  };

  const isPermissionRoot = name => (fastify.tenant?.permissions?.modules || []).some(item => item && String(item.code) === name);

  const permissionSet = ctx => new Set(ctx?.permissions || []);

  const defaults = {
    onPermissionsSynced: async ({ tree, sourceKey }) => {
      if (fastify.tenant?.setPermissionSource) {
        fastify.tenant.setPermissionSource(sourceKey, tree, { defaultDisabled: true });
      }
    },
    onPermissionsRemoved: async ({ sourceKey }) => {
      if (fastify.tenant?.removePermissionSource) {
        fastify.tenant.removePermissionSource(sourceKey);
      }
    },
    filterCenterApps: async ({ apps, request }) => {
      const tenant = fastify.tenant;
      const roots = new Set((tenant?.permissions?.modules || []).map(item => item && String(item.code)));
      if (!apps.some(app => roots.has(app.name))) {
        return apps;
      }
      let tenantId;
      try {
        await tenant.authenticate.tenantUser(request);
        tenantId = request.tenantUserInfo?.tenantId;
      } catch (e) {
        return apps;
      }
      if (!tenantId) {
        return apps;
      }
      const { codes } = await tenant.services.permission.tenantLevelList({ tenantId });
      const enabled = new Set(codes.map(code => String(code).split(':')[0]));
      return apps.filter(app => !roots.has(app.name) || enabled.has(app.name));
    },
    getTenantId: async ({ request }) => {
      const ctx = await resolveTenantContext(request);
      return ctx ? ctx.tenantId : null;
    },
    canManageDisplay: async ({ request, tenantId }) => {
      if (!(await isSuperAdminRequest(request))) {
        return false;
      }
      if (tenantId) {
        return !!(await fastify.tenant.models.tenant.count({ where: { id: tenantId } }));
      }
      return true;
    },
    canUseApp: async ({ app, request }) => {
      const ctx = await resolveTenantContext(request);
      if (!ctx) {
        return false;
      }
      if (!isPermissionRoot(app.name)) {
        return { tenantId: ctx.tenantId };
      }
      const { codes } = await fastify.tenant.services.permission.tenantLevelList({ tenantId: ctx.tenantId });
      if (!codes.some(code => String(code).split(':')[0] === app.name)) {
        return false;
      }
      const owned = ctx.isAdmin || [...permissionSet(ctx)].some(code => String(code).split(':')[0] === app.name);
      return owned ? { tenantId: ctx.tenantId } : false;
    },
    filterCenterMenus: async ({ menus, app, request }) => {
      const ctx = await resolveTenantContext(request);
      if (!ctx) {
        return [];
      }
      const perms = permissionSet(ctx);
      const checkPermission = isPermissionRoot(app.name);
      const visible = node => !node.permissionCode || !checkPermission || ctx.isAdmin || perms.has(node.permissionCode);
      const filter = list =>
        list
          .filter(visible)
          .map(node => (node.children ? Object.assign({}, node, { children: filter(node.children) }) : node))
          .filter(node => !node.children || node.children.length);
      return filter(menus);
    },
    getPermissionRootCodes: async () => {
      const modules = fastify.tenant?.permissions?.modules || [];
      return modules
        .map(item => item && item.code)
        .filter(Boolean)
        .map(String);
    },
    resolveVersionFile: async ({ fileId }) => {
      const { buffer } = await fastify.fileManager.services.fileRecord.getFileBlob({ id: fileId });
      return buffer;
    },
    saveIconFile: async ({ buffer, filename, mimetype }) => {
      const existingId = await findExistingFileIdByHash(fastify, buffer);
      if (existingId) {
        return existingId;
      }
      const record = await fastify.fileManager.services.fileRecord.uploadToFileSystem({
        file: { filename, encoding: '7bit', mimetype, buffer }
      });
      return record.id;
    },
    /**
     * 菜单 icon 落盘后解析为同源 file-id 代理 URL（勿用 getFileUrl：OSS 会吐绝对链，前端无法按主题色着色）。
     * 形如 /api/v1/static/file-id/{id}?filename=xxx.svg
     */
    resolveFileUrl: async fileId => {
      const prefix = fastify.fileManager.options.prefix;
      let filename = 'icon.svg';
      try {
        const file = await fastify.fileManager.services.fileRecord.getFileInstance({ id: fileId });
        if (file?.filename) {
          filename = file.filename;
        }
      } catch (_) {
        /* 无记录时仍返回可请求的 file-id 路径 */
      }
      return `${prefix}/file-id/${fileId}?filename=${encodeURIComponent(filename)}`;
    }
  };

  return Object.assign({}, defaults, flattenOidc(oidc), rest);
};

module.exports = createKneHostOptions;
module.exports.createKneHostOptions = createKneHostOptions;
module.exports.flattenOidc = flattenOidc;
