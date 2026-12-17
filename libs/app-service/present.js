const path = require('node:path');
const { maskEnvForResponse, normalizeSecretKeys, collectSecretKeys } = require('../utils/env');
const { parseLabelI18n, hasLabels } = require('../utils/labelI18n');
const { KIND_MANAGED, KIND_LINKED, isLinked, linkedBaseUrl } = require('../utils/appKind');

const registerPresent = ctx => {
  const { options, models, httpError } = ctx;

  const appRoot = name => path.join(options.appsRoot, name);
  const mountPrefix = name => `${options.pathPrefix.replace(/\/$/, '')}/${name}`;

  const resolveSecretEnvKeys = appLike => normalizeSecretKeys(appLike?.options?.secretEnvKeys);
  // 未设置视为公开（与远程组件默认公开一致）
  const isAppPublic = appLike => appLike?.options?.isPublic !== false;
  // 分组选择器的值可能是整条分组记录（含 id/children/options），只保留 code/name
  const normalizeCategory = category => {
    if (!category) {
      return null;
    }
    if (typeof category !== 'object') {
      return String(category);
    }
    return category.code ? { code: category.code, name: category.name || category.code } : null;
  };
  /**
   * 入口 path 一律相对应用根入库。
   * 详情/中心列表若曾把绝对 url 写回 options.entries，或出现 /http://… 脏数据，这里剥成 pathname，避免与 baseUrl 重复拼接。
   */
  const toRelativeEntryPath = raw => {
    let path = String(raw || '').trim();
    if (!path) {
      return '';
    }
    for (let i = 0; i < 8; i += 1) {
      if (/^https?:\/\//i.test(path)) {
        try {
          const u = new URL(path);
          path = `${u.pathname || '/'}${u.search || ''}${u.hash || ''}` || '/';
          continue;
        } catch (e) {
          return '';
        }
      }
      if (/^\/https?:\/\//i.test(path)) {
        path = path.slice(1);
        continue;
      }
      break;
    }
    if (!path.startsWith('/')) {
      path = `/${path}`;
    }
    return path;
  };

  // 应用入口：label + 相对应用根的 path；去空、补前导 /、按 path 去重；showInCenter 未设置视为开放给前台
  const normalizeEntries = entries => {
    const seen = new Set();
    return (Array.isArray(entries) ? entries : []).reduce((result, item) => {
      const label = String(item?.label || '').trim();
      const entryPath = toRelativeEntryPath(item?.path);
      if (!label || !entryPath) {
        return result;
      }
      if (!seen.has(entryPath)) {
        seen.add(entryPath);
        result.push({ label, path: entryPath, showInCenter: item?.showInCenter !== false });
      }
      return result;
    }, []);
  };
  /** 详情「主页」Tab / iframe 地址：相对应用根，默认 /；允许完整 http(s) URL */
  const normalizeHomePath = value => {
    if (value == null || value === '') {
      return '/';
    }
    const raw = String(value).trim();
    if (/^https?:\/\//i.test(raw)) {
      return raw.replace(/\/+$/, '') || raw;
    }
    const path = raw.startsWith('/') ? raw : `/${raw}`;
    return path.length > 1 ? path.replace(/\/+$/, '') : '/';
  };
  const resolveEntries = appLike => {
    const linked = isLinked(appLike);
    const remote = linked ? linkedBaseUrl(appLike) : null;
    const base = remote || mountPrefix(appLike.name);
    return normalizeEntries(appLike.options?.entries).map(entry => {
      // path 始终相对，仅 url 拼绝对；linked 若把 path 改成绝对再经 save 回写会与 baseUrl 叠成 http://host/http://host/...
      const pathPart = entry.path;
      const url = `${String(base).replace(/\/+$/, '')}${pathPart}`;
      return Object.assign({}, entry, { path: pathPart, url });
    });
  };

  const toPublicApp = app => {
    if (!app) {
      return null;
    }
    const json = typeof app.toJSON === 'function' ? app.toJSON() : { ...app };
    const explicitSecrets = resolveSecretEnvKeys(json);
    const envOpts = Object.assign({}, options, { secretEnvKeys: explicitSecrets });
    json.env = maskEnvForResponse(json.env || {}, envOpts);
    json.passthroughEnvKeys = options.passthroughEnvKeys || [];
    json.secretEnvKeys = collectSecretKeys(json.env || {}, envOpts);
    const linked = isLinked(json);
    const remote = linked ? linkedBaseUrl(json) : null;
    json.pathUrl = remote ? `${remote}/` : `${mountPrefix(json.name)}/`;
    json.openUrl = json.pathUrl;
    json.kind = linked ? KIND_LINKED : KIND_MANAGED;
    json.category = json.options?.category || null;
    json.isPublic = isAppPublic(json);
    json.homePath = normalizeHomePath(json.options?.homePath);
    json.entries = resolveEntries(json);
    const appDefaultDisplayMode = json.options?.defaultDisplayMode;
    json.defaultDisplayMode = appDefaultDisplayMode === 'menu' || appDefaultDisplayMode === 'center' ? appDefaultDisplayMode : null;
    return json;
  };

  /** 应用默认展示方式：center / menu；空值清除，回落到插件 defaultDisplayMode */
  const normalizeDefaultDisplayMode = raw => {
    if (raw === undefined) {
      return undefined;
    }
    if (raw === null || raw === '') {
      return null;
    }
    if (raw !== 'center' && raw !== 'menu') {
      httpError(400, 'defaultDisplayMode 只能是 center / menu');
    }
    return raw;
  };

  const getByName = async name => {
    const app = await models.app.findOne({ where: { name } });
    if (!app) {
      httpError(404, `app ${name} not found`);
    }
    return app;
  };

  /** 应用中心配置的多语言名称：空对象与 null 都存 null；不合法 400 */
  const normalizeAppLabels = raw => {
    if (raw === null) {
      return null;
    }
    const { value, error } = parseLabelI18n(raw);
    if (error) {
      httpError(400, error);
    }
    return hasLabels(value) ? value : null;
  };

  const withPlatformHint = (url, app) => {
    const issuer = isLinked(app) ? app.options?.oidc?.issuer : null;
    if (!issuer || !url) {
      return url;
    }
    const [head, hash] = String(url).split('#');
    const joined = `${head}${head.includes('?') ? '&' : '?'}oidc_iss=${encodeURIComponent(issuer)}`;
    return hash === undefined ? joined : `${joined}#${hash}`;
  };

  Object.assign(ctx, {
    appRoot,
    mountPrefix,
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
    withPlatformHint
  });
};

module.exports = registerPresent;
