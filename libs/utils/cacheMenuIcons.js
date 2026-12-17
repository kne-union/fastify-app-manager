const { isLinked, linkedBaseUrl } = require('./appKind');
const { isRelativeIconPath } = require('./menuManifest');
const { normalizeMenuSvg } = require('./normalizeMenuSvg');

const MAX_ICON_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

const collectRelativeIcons = menus => {
  const paths = new Set();
  const visit = list => {
    (Array.isArray(list) ? list : []).forEach(menu => {
      if (isRelativeIconPath(menu?.icon)) {
        paths.add(menu.icon);
      }
      if (menu?.children?.length) {
        visit(menu.children);
      }
    });
  };
  visit(menus);
  return [...paths];
};

/**
 * @param {Array} menus
 * @param {Record<string, string>} urlByPath 相对路径 → 同源 file URL
 * @param {Record<string, string>} [svgByPath] 相对路径 → 规范化 iconSvg
 */
const rewriteMenuIcons = (menus, urlByPath, svgByPath = {}) =>
  (Array.isArray(menus) ? menus : []).map(menu => {
    const next = Object.assign({}, menu);
    const path = menu.icon;
    if (isRelativeIconPath(path)) {
      if (urlByPath[path]) {
        next.icon = urlByPath[path];
      }
      if (svgByPath[path]) {
        next.iconSvg = svgByPath[path];
      }
    }
    if (Array.isArray(menu.children)) {
      next.children = rewriteMenuIcons(menu.children, urlByPath, svgByPath);
    }
    return next;
  });

const iconBaseUrl = ({ app, upstreamHost }) => {
  if (isLinked(app)) {
    return String(linkedBaseUrl(app) || '').replace(/\/+$/, '');
  }
  if (!app?.port) {
    return '';
  }
  return `http://${upstreamHost || '127.0.0.1'}:${app.port}`;
};

/** http(s) 绝对链（含 OSS 签名 URL）会过期，且跨域 <img> 失败时显示裂图。 */
const isAbsoluteHttpUrl = icon => /^https?:\/\//i.test(String(icon || '').trim());

const hasInlineMenuSvg = menu => typeof menu?.iconSvg === 'string' && /^\s*<svg\b/i.test(menu.iconSvg);

/**
 * 快照里的图标不能离线稳定显示：icon 是 http(s) 绝对链，且没有可内联的 iconSvg。
 * 同源 /api/.../file-id 或已写入的 iconSvg 不算。
 */
const menuIconsUnstable = menus => {
  const visit = list =>
    (Array.isArray(list) ? list : []).some(menu => {
      if (isAbsoluteHttpUrl(menu?.icon) && !hasInlineMenuSvg(menu)) {
        return true;
      }
      return menu?.children?.length ? visit(menu.children) : false;
    });
  return visit(menus);
};

const filenameOf = (iconPath, mimetype) => {
  const base = decodeURIComponent(
    String(iconPath || '')
      .split(/[/?#]/)
      .pop() || ''
  );
  if (/\.[a-z0-9]{2,5}$/i.test(base)) {
    return base;
  }
  if (String(mimetype || '').includes('svg')) {
    return 'icon.svg';
  }
  return 'icon.png';
};

/**
 * 拉取菜单相对路径 icon，经 saveIconFile 存入宿主 file-manager，并改写为同源静态 URL；
 * SVG 同时写入规范化后的 iconSvg。iconSvg 是离线稳定体：不依赖签名链，应用挂了仍可内联。
 * resolveFileUrl 若返回 http(s) 绝对链（getFileUrl / OSS 签名），不写入 menu.icon，只保留 iconSvg。
 * 未配置 saveIconFile / resolveFileUrl 时原样返回。
 */
const cacheMenuIcons = async ({ app, menus, upstreamHost, saveIconFile, resolveFileUrl, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, log } = {}) => {
  if (typeof saveIconFile !== 'function' || typeof resolveFileUrl !== 'function') {
    return menus;
  }
  const base = iconBaseUrl({ app, upstreamHost });
  if (!base || !/^https?:\/\//i.test(base)) {
    return menus;
  }
  const relativeIcons = collectRelativeIcons(menus);
  if (!relativeIcons.length) {
    return menus;
  }

  const urlByPath = {};
  const svgByPath = {};
  await Promise.all(
    relativeIcons.map(async iconPath => {
      try {
        const url = `${base}/${iconPath.replace(/^\/+/, '')}`;
        const response = await fetchImpl(url, {
          headers: { accept: 'image/*,*/*;q=0.1' },
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
          return;
        }
        const mimetype = String(response.headers.get('content-type') || '')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (!mimetype.startsWith('image/')) {
          return;
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        if (!buffer.length || buffer.length > MAX_ICON_BYTES) {
          return;
        }
        const fileId = await saveIconFile({
          buffer,
          filename: filenameOf(iconPath, mimetype),
          mimetype
        });
        if (!fileId) {
          return;
        }
        const fileUrl = await resolveFileUrl(fileId);
        // 绝对链会过期。不落进快照；SVG 仍靠下面的 iconSvg 离线显示。
        if (fileUrl && !isAbsoluteHttpUrl(fileUrl)) {
          urlByPath[iconPath] = fileUrl;
        }
        if (mimetype.includes('svg')) {
          const iconSvg = normalizeMenuSvg(buffer.toString('utf8'));
          if (iconSvg) {
            svgByPath[iconPath] = iconSvg;
          }
        }
      } catch (err) {
        log?.warn?.({ err, app: app?.name, iconPath }, 'cache menu icon to file-manager failed');
      }
    })
  );

  return Object.keys(urlByPath).length || Object.keys(svgByPath).length ? rewriteMenuIcons(menus, urlByPath, svgByPath) : menus;
};

module.exports = {
  MAX_ICON_BYTES,
  isAbsoluteHttpUrl,
  menuIconsUnstable,
  collectRelativeIcons,
  rewriteMenuIcons,
  cacheMenuIcons
};
