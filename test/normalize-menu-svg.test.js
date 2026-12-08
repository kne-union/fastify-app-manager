const { expect } = require('chai');
const { normalizeMenuSvg, MAX_SVG_CHARS } = require('../libs/utils/normalizeMenuSvg');

describe('normalizeMenuSvg', () => {
  it('把硬编码 fill/stroke 收成 currentColor，并统一 20×20', () => {
    const raw =
      '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">' +
      '<path d="M0 0h10v10H0z" fill="#333" stroke="black"></path>' +
      '</svg>';
    const out = normalizeMenuSvg(raw);
    expect(out).to.include('width="20"');
    expect(out).to.include('height="20"');
    expect(out).to.include('viewBox="0 0 1024 1024"');
    expect(out).to.include('fill="currentColor"');
    expect(out).to.include('stroke="currentColor"');
    expect(out).to.not.include('#333');
    expect(out).to.not.include('black');
  });

  it('保留 none / transparent / url(#id)', () => {
    const raw =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">' +
      '<path fill="none" stroke="url(#g)" d="M0 0h1v1H0z"/>' +
      '</svg>';
    const out = normalizeMenuSvg(raw);
    expect(out).to.include('fill="none"');
    expect(out).to.include('stroke="url(#g)"');
  });

  it('剥掉 script 与 on* 事件', () => {
    const raw =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" onclick="alert(1)">' +
      '<script>alert(2)</script>' +
      '<path d="M0 0h1v1H0z" fill="#000"/>' +
      '</svg>';
    const out = normalizeMenuSvg(raw);
    expect(out).to.not.match(/<script/i);
    expect(out).to.not.match(/onclick/i);
    expect(out).to.include('fill="currentColor"');
  });

  it('非法或超长返回 null', () => {
    expect(normalizeMenuSvg('<div/>')).to.equal(null);
    expect(normalizeMenuSvg('x'.repeat(MAX_SVG_CHARS + 1))).to.equal(null);
    expect(normalizeMenuSvg(null)).to.equal(null);
  });

  it('去掉 XML 声明后仍可规范化', () => {
    const raw = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><path fill="#f00" d="M0 0h1v1H0z"/></svg>';
    const out = normalizeMenuSvg(raw);
    expect(out).to.match(/^<svg\b/i);
    expect(out).to.include('fill="currentColor"');
  });
});
