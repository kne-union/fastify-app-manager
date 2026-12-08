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
 * SVG 同时写入规范化后的 iconSvg，供前端内联跟侧栏 currentColor。
 * 应用挂了时网关无法回源子应用静态资源，但 snapshot 内 icon/iconSvg 仍可用。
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
        if (fileUrl) {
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
  collectRelativeIcons,
  rewriteMenuIcons,
  cacheMenuIcons
};
