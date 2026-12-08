/** 菜单内联 SVG 文本上限（字符），防止 snapshot 膨胀 */
const MAX_SVG_CHARS = 64 * 1024;

const KEEP_PAINT = /^(none|transparent|currentcolor)$/i;

const isKeepPaint = value => {
  const v = String(value || '').trim();
  return !v || KEEP_PAINT.test(v) || /^url\(/i.test(v);
};

/**
 * 将子应用菜单 SVG 规范化为可内联的 currentColor 图标。
 * 仅用于本插件自行拉取的可信静态资源，不是通用 HTML 消毒器。
 * @param {string} raw
 * @returns {string|null}
 */
const normalizeMenuSvg = raw => {
  if (typeof raw !== 'string') {
    return null;
  }
  let text = raw.replace(/^\uFEFF/, '').trim();
  text = text.replace(/^<\?xml\b[^?]*\?>\s*/i, '');
  text = text.replace(/^<!DOCTYPE\b[^>]*>\s*/i, '');
  if (!/^<svg\b/i.test(text)) {
    return null;
  }
  if (text.length > MAX_SVG_CHARS) {
    return null;
  }

  text = text.replace(/<(script|foreignObject|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  text = text.replace(/<(script|foreignObject|iframe|object|embed)\b[^>]*\/>/gi, '');
  text = text.replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  text = text.replace(/\s+(?:href|xlink:href)\s*=\s*("\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '');

  text = text.replace(/\s(fill|stroke)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi, (match, attr, _all, d1, d2, d3) => {
    const val = d1 != null ? d1 : d2 != null ? d2 : d3 || '';
    if (isKeepPaint(val)) {
      return match;
    }
    return ` ${attr}="currentColor"`;
  });

  text = text.replace(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi, (_match, _all, d1, d2) => {
    let style = d1 != null ? d1 : d2 || '';
    style = style.replace(/(^|;)\s*(fill|stroke)\s*:\s*([^;]*)/gi, (m, sep, prop, val) => {
      if (isKeepPaint(val)) {
        return m;
      }
      return `${sep}${prop}:currentColor`;
    });
    style = style.replace(/(^|;)\s*color\s*:\s*[^;]*/gi, '$1');
    style = style.replace(/;;+/g, ';').replace(/^;|;$/g, '').trim();
    return style ? ` style="${style}"` : '';
  });

  text = text.replace(/^<svg\b([^>]*)>/i, (_match, attrs) => {
    let a = attrs;
    if (/\bwidth\s*=/i.test(a)) {
      a = a.replace(/\bwidth\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, 'width="20"');
    } else {
      a += ' width="20"';
    }
    if (/\bheight\s*=/i.test(a)) {
      a = a.replace(/\bheight\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, 'height="20"');
    } else {
      a += ' height="20"';
    }
    if (!/\bfill\s*=/i.test(a)) {
      a += ' fill="currentColor"';
    }
    return `<svg${a}>`;
  });

  return text;
};

module.exports = {
  MAX_SVG_CHARS,
  normalizeMenuSvg
};
