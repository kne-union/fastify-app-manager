const path = require('node:path');
const fs = require('fs-extra');
const portPool = require('../utils/portPool');
const { createPm2Name } = require('../utils/hostName');
const { applyEnvPatch, normalizeSecretKeys, omitSystemEnv, isSystemEnvKey } = require('../utils/env');
const { ensureLogFiles } = require('../utils/logFiles');
const pwaDocument = require('@kne/pwa-document');
const { mergeLabelI18n, appDefaultLabels, hasLabels } = require('../utils/labelI18n');
const { isServed, SERVED_STATUSES } = require('../utils/appAvailability');
const { KIND_MANAGED, KIND_LINKED, isLinked, linkedBaseUrl } = require('../utils/appKind');

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;

const registerRecords = ctx => {
  const {
    fastify,
    options,
    models,
    httpError,
    appRoot,
    resolveSecretEnvKeys,
    isAppPublic,
    normalizeCategory,
    normalizeEntries,
    normalizeHomePath,
    normalizeDefaultDisplayMode,
    normalizeAppLabels,
    getByName,
    toPublicApp,
    resolveEntries,
    mountPrefix,
    withPlatformHint,
    deployProgress,
    lastDeployment
  } = ctx;

  const create = async data => {
    const { name, label, labelI18n, domain, icon, description, category, isPublic, entries, homePath, defaultDisplayMode, env, pm2Config, options: appOptions } = data;
    if (!name || !NAME_RE.test(name)) {
      httpError(400, 'invalid name: use lowercase slug [a-z0-9-]');
    }
    if (!label) {
      httpError(400, 'label is required');
    }
    const labels = labelI18n === undefined ? null : normalizeAppLabels(labelI18n);
    const exists = await models.app.findOne({ where: { name } });
    if (exists) {
      httpError(409, `app ${name} already exists`);
    }
    if (domain) {
      const domainTaken = await models.app.findOne({ where: { domain } });
      if (domainTaken) {
        httpError(409, `domain ${domain} already bound`);
      }
    }

    await fs.ensureDir(options.appsRoot);
    const rootPath = appRoot(name);
    await fs.ensureDir(rootPath);
    await fs.ensureDir(path.join(rootPath, 'versions'));
    await ensureLogFiles(rootPath);

    const port = await portPool.allocate({
      models,
      portMin: options.portMin,
      portMax: options.portMax,
      host: options.upstreamHost
    });

    const normalizedOptions = Object.assign({}, appOptions || {});
    if (normalizedOptions.secretEnvKeys !== undefined) {
      normalizedOptions.secretEnvKeys = normalizeSecretKeys(normalizedOptions.secretEnvKeys);
    }
    if (category !== undefined) {
      normalizedOptions.category = normalizeCategory(category);
    }
    if (isPublic !== undefined) {
      normalizedOptions.isPublic = !!isPublic;
    }
    if (entries !== undefined) {
      normalizedOptions.entries = normalizeEntries(entries);
    }
    if (homePath !== undefined || normalizedOptions.homePath !== undefined) {
      normalizedOptions.homePath = normalizeHomePath(homePath !== undefined ? homePath : normalizedOptions.homePath);
    } else {
      normalizedOptions.homePath = '/';
    }
    const nextDefaultDisplayMode = normalizeDefaultDisplayMode(defaultDisplayMode !== undefined ? defaultDisplayMode : normalizedOptions.defaultDisplayMode);
    if (nextDefaultDisplayMode === null) {
      delete normalizedOptions.defaultDisplayMode;
    } else if (nextDefaultDisplayMode !== undefined) {
      normalizedOptions.defaultDisplayMode = nextDefaultDisplayMode;
    } else {
      delete normalizedOptions.defaultDisplayMode;
    }

    let app;
    try {
      app = await models.app.create({
        name,
        label,
        labelI18n: labels,
        kind: KIND_MANAGED,
        domain: domain || null,
        icon: icon || null,
        description: description || null,
        env: omitSystemEnv(env, options.systemEnvKeys),
        pm2Config: pm2Config || {},
        options: normalizedOptions,
        port,
        status: 'idle',
        rootPath,
        pm2Name: createPm2Name(options.hostName, name),
        message: null
      });
    } catch (e) {
      if (e.name === 'SequelizeUniqueConstraintError') {
        httpError(409, `app ${name} already exists`);
      }
      throw e;
    }
    return toPublicApp(app);
  };

  const save = async ({ name, category, isPublic, entries, homePath, defaultDisplayMode, labelI18n, ...data }) => {
    const app = await getByName(name);
    const omit = ['name', 'port', 'rootPath', 'pm2Name', 'status', 'currentVersionId', 'homePath', 'defaultDisplayMode', 'kind', 'pathUrl', 'openUrl', 'entries', 'category', 'isPublic', 'secretEnvKeys', 'passthroughEnvKeys'];
    const patch = {};
    for (const [k, v] of Object.entries(data)) {
      if (omit.includes(k) || v === undefined) {
        continue;
      }
      patch[k] = v;
    }
    if (labelI18n !== undefined) {
      patch.labelI18n = normalizeAppLabels(labelI18n);
    }
    // 空域名存 null：domain 有唯一约束，多个应用存 '' 会冲突
    if (patch.domain !== undefined) {
      patch.domain = patch.domain || null;
    }
    if (patch.domain) {
      const domainTaken = await models.app.findOne({ where: { domain: patch.domain } });
      if (domainTaken && domainTaken.name !== name) {
        httpError(409, `domain ${patch.domain} already bound`);
      }
    }
    if (patch.env) {
      const secretEnvKeys = resolveSecretEnvKeys(app);
      patch.env = applyEnvPatch(app.env || {}, patch.env, Object.assign({}, options, { secretEnvKeys }));
    }
    if (patch.options && patch.options.secretEnvKeys !== undefined) {
      patch.options = Object.assign({}, patch.options, {
        secretEnvKeys: normalizeSecretKeys([...resolveSecretEnvKeys(app), ...patch.options.secretEnvKeys])
      });
    }
    if (category !== undefined) {
      patch.options = Object.assign({}, patch.options || app.options || {}, { category: normalizeCategory(category) });
    }
    if (isPublic !== undefined) {
      patch.options = Object.assign({}, patch.options || app.options || {}, { isPublic: !!isPublic });
    }
    if (entries !== undefined) {
      patch.options = Object.assign({}, patch.options || app.options || {}, { entries: normalizeEntries(entries) });
    }
    if (homePath !== undefined) {
      patch.options = Object.assign({}, patch.options || app.options || {}, { homePath: normalizeHomePath(homePath) });
    }
    if (defaultDisplayMode !== undefined) {
      const nextDefaultDisplayMode = normalizeDefaultDisplayMode(defaultDisplayMode);
      const nextOptions = Object.assign({}, patch.options || app.options || {});
      if (nextDefaultDisplayMode === null) {
        delete nextOptions.defaultDisplayMode;
      } else {
        nextOptions.defaultDisplayMode = nextDefaultDisplayMode;
      }
      patch.options = nextOptions;
    }
    await app.update(patch);
    return toPublicApp(app);
  };

  const saveEnv = async ({ name, env, secretEnvKeys: nextSecretKeys } = {}) => {
    const app = await getByName(name);
    if (isLinked(app)) {
      httpError(400, '外部应用环境变量只读，请在远程部署侧修改后重启');
    }
    // 密钥类型不可撤销，只随变量删除而移除
    const secretEnvKeys = normalizeSecretKeys([...resolveSecretEnvKeys(app), ...(nextSecretKeys || [])]);
    // PORT 由端口池分配，启动时总会覆盖，不接受外部写入
    const { PORT, ...envPatch } = env || {};
    const nextEnv = applyEnvPatch(app.env || {}, envPatch, Object.assign({}, options, { secretEnvKeys }));
    const cleanedSecrets = secretEnvKeys.filter(key => !isSystemEnvKey(key, options.systemEnvKeys) && Object.prototype.hasOwnProperty.call(nextEnv, key));
    await app.update({
      env: nextEnv,
      options: Object.assign({}, app.options || {}, { secretEnvKeys: cleanedSecrets })
    });
    await app.reload();
    return toPublicApp(app);
  };

  // linked 应用的状态来自健康检查，子应用重启恢复后在这里补一次复查（节流）
  const recheckLinkedHealth = () => fastify[options.name].services.link?.recheckUnhealthyLinked?.();

  const list = async ({ filter = {}, perPage = 20, currentPage = 1 } = {}) => {
    await recheckLinkedHealth();
    const where = {};
    if (filter.status) {
      where.status = filter.status;
    }
    if (filter.keyword) {
      const { Op } = fastify.sequelize.Sequelize;
      where[Op.or] = [{ name: { [Op.like]: `%${filter.keyword}%` } }, { label: { [Op.like]: `%${filter.keyword}%` } }];
    }
    const { rows, count } = await models.app.findAndCountAll({
      where,
      offset: perPage * (currentPage - 1),
      limit: perPage,
      order: [['createdAt', 'DESC']]
    });
    return {
      pageData: rows.map(row => Object.assign(toPublicApp(row), { deployment: deployProgress.active(row.name) })),
      totalCount: count
    };
  };

  const centerList = async ({ publicOnly = false, request, includeMenuApps = false, includeUnavailable = false } = {}) => {
    await recheckLinkedHealth();
    // includeUnavailable：挂了（error）但有缓存的应用也返回，供菜单与展示设置按上一次的快照继续提供；应用中心卡片与公开列表只含运行中
    const withDown = includeUnavailable && !publicOnly;
    const rows = await models.app.findAll({ where: { status: withDown ? SERVED_STATUSES : 'running' }, order: [['createdAt', 'DESC']] });
    let pageData = rows
      .filter(app => (withDown ? isServed(app) : true))
      .filter(app => !publicOnly || isAppPublic(app))
      .map(app => {
        const active = deployProgress.active(app.name);
        const linked = isLinked(app);
        const base = linked ? linkedBaseUrl(app) : null;
        const pathUrl = linked && base ? `${base}/` : `${mountPrefix(app.name)}/`;
        const entries = resolveEntries(app)
          .filter(entry => entry.showInCenter)
          .map(entry => Object.assign(entry, { url: withPlatformHint(entry.url, app) }));
        const defaultLabels = appDefaultLabels(app);
        return {
          name: app.name,
          label: app.label,
          ...(hasLabels(defaultLabels) ? { labelI18n: defaultLabels } : {}),
          kind: linked ? KIND_LINKED : KIND_MANAGED,
          status: app.status,
          icon: app.icon,
          description: app.description,
          category: app.options?.category || null,
          isPublic: isAppPublic(app),
          pathUrl,
          openUrl: withPlatformHint(pathUrl, app),
          entries,
          deployment: active ? { source: active.source } : null
        };
      });
    // 登录用户的应用中心可由宿主按租户/权限裁剪（公开列表无登录态，不裁剪）
    if (!publicOnly && request && typeof options.filterCenterApps === 'function') {
      const filtered = await options.filterCenterApps({ apps: pageData, request });
      if (Array.isArray(filtered)) {
        pageData = filtered;
      }
    }
    // 租户设置为「左菜单展示」的应用不再出现在应用中心（includeMenuApps 供菜单与展示设置自身使用）
    if (!publicOnly && request && !includeMenuApps) {
      const menuNames = await fastify[options.name].services.menu.menuDisplayedNames({ request, names: pageData.map(item => item.name) });
      if (menuNames.size) {
        pageData = pageData.filter(item => !menuNames.has(item.name));
      }
    }
    // 租户为应用配置的多语言名称覆盖默认名称后随列表下发，前端按当前语言取 labelI18n，没有则用 label
    if (!publicOnly && request) {
      const labels = await fastify[options.name].services.menu.tenantLabels({ request, names: pageData.map(item => item.name) });
      pageData = pageData.map(item => (labels.has(item.name) ? Object.assign({}, item, { labelI18n: mergeLabelI18n(item.labelI18n, labels.get(item.name)) }) : item));
    }
    return { pageData, totalCount: pageData.length };
  };

  const pwaOptions = () => ({ manifestPrefix: options.prefix, staticPrefix: options.pwaIconPrefix });

  /** 公开应用的 webmanifest；path 为应用入口地址，不传或不匹配时用应用根路径 */
  const pwaManifest = async ({ name, path: surfacePath } = {}) => {
    const { pageData } = await centerList({ publicOnly: true });
    const app = pageData.find(item => item.name === name);
    if (!app) {
      httpError(404, `app ${name} not found`);
    }
    const surfaces = pwaDocument.appSurfaces(app);
    const wanted = pwaDocument.normalizePath(surfacePath || app.pathUrl);
    const surface = surfaces.find(item => pwaDocument.normalizePath(item.path) === wanted) || surfaces[0];
    return pwaDocument.buildWebManifest(app, {
      path: surface.path,
      title: surface.title,
      icon: pwaDocument.iconUrlFor(app.icon, pwaOptions())
    });
  };

  /** 按请求路径匹配公开应用入口，shellEntries 为宿主自身页面；无匹配返回 null */
  const resolvePwaEntry = async (urlPath, { shellEntries = [], defaultIcon } = {}) => {
    const { pageData } = await centerList({ publicOnly: true });
    return pwaDocument.resolveEntry(urlPath, pageData, Object.assign(pwaOptions(), { shellEntries, defaultIcon }));
  };

  const detail = async ({ name }) => {
    const app = await getByName(name);
    return Object.assign(toPublicApp(app), {
      pm2Defaults: options.pm2Defaults || {},
      deployment: deployProgress.active(app.name),
      lastDeployment: await lastDeployment(app.name)
    });
  };

  const findByHost = async (host, { running = true } = {}) => {
    if (!host) {
      return null;
    }
    const hostname = String(host).split(':')[0].toLowerCase();
    return models.app.findOne({ where: Object.assign({ domain: hostname }, running ? { status: 'running' } : {}) });
  };

  const findByPathName = async (name, { running = true } = {}) => {
    return models.app.findOne({ where: Object.assign({ name }, running ? { status: 'running' } : {}) });
  };

  Object.assign(ctx, {
    create,
    save,
    saveEnv,
    list,
    centerList,
    pwaManifest,
    resolvePwaEntry,
    detail,
    findByHost,
    findByPathName
  });
};

module.exports = registerRecords;
