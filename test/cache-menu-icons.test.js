const { expect } = require('chai');
const http = require('node:http');
const { collectRelativeIcons, rewriteMenuIcons, cacheMenuIcons, menuIconsUnstable } = require('../libs/utils/cacheMenuIcons');

describe('cacheMenuIcons', () => {
  it('collectRelativeIcons 只收集相对路径', () => {
    const menus = [
      { key: 'a', icon: 'menu-icons/a.svg' },
      {
        key: 'b',
        icon: '/app/x/menu-icons/b.svg',
        children: [{ key: 'c', icon: 'menu-icons/c.svg' }, { key: 'd', icon: 'https://cdn.example/d.svg' }]
      },
      { key: 'e', icon: 'orders' }
    ];
    expect(collectRelativeIcons(menus).sort()).to.deep.equal(['menu-icons/a.svg', 'menu-icons/c.svg']);
  });

  it('rewriteMenuIcons 按 map 改写', () => {
    const menus = [{ key: 'a', icon: 'menu-icons/a.svg', children: [{ key: 'b', icon: 'menu-icons/b.svg' }] }];
    const next = rewriteMenuIcons(menus, { 'menu-icons/a.svg': '/api/v1/static/file/a.svg?filename=a.svg' });
    expect(next[0].icon).to.equal('/api/v1/static/file/a.svg?filename=a.svg');
    expect(next[0].children[0].icon).to.equal('menu-icons/b.svg');
  });

  it('拉取成功：经 saveIconFile + resolveFileUrl 改写为同源 URL，并写入 iconSvg', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path fill="#333" d="M0 0h1v1H0z"/></svg>');
    const server = await new Promise(resolve => {
      const s = http.createServer((req, res) => {
        if (req.url === '/menu-icons/workspace.svg') {
          res.writeHead(200, { 'content-type': 'image/svg+xml' });
          return res.end(svg);
        }
        res.writeHead(404);
        res.end();
      });
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const saved = [];
    const menus = await cacheMenuIcons({
      app: { name: 'coach', kind: 'linked', options: { baseUrl: `http://127.0.0.1:${port}` } },
      menus: [{ key: 'home', icon: 'menu-icons/workspace.svg' }],
      saveIconFile: async file => {
        saved.push(file);
        return 'file-1';
      },
      resolveFileUrl: async id => `/api/v1/static/file-id/${id}?filename=workspace.svg`
    });
    expect(saved).to.have.length(1);
    expect(saved[0].mimetype).to.equal('image/svg+xml');
    expect(menus[0].icon).to.equal('/api/v1/static/file-id/file-1?filename=workspace.svg');
    expect(menus[0].iconSvg).to.be.a('string');
    expect(menus[0].iconSvg).to.include('width="20"');
    expect(menus[0].iconSvg).to.include('fill="currentColor"');
    expect(menus[0].iconSvg).to.not.include('#333');
    await new Promise(resolve => server.close(resolve));
  });

  it('rewriteMenuIcons 可同时写 icon 与 iconSvg', () => {
    const menus = [{ key: 'a', icon: 'menu-icons/a.svg' }];
    const next = rewriteMenuIcons(
      menus,
      { 'menu-icons/a.svg': '/api/v1/static/file-id/1?filename=a.svg' },
      { 'menu-icons/a.svg': '<svg fill="currentColor" width="20" height="20"/>' }
    );
    expect(next[0].icon).to.equal('/api/v1/static/file-id/1?filename=a.svg');
    expect(next[0].iconSvg).to.include('currentColor');
  });

  it('未配置 saveIconFile 时不改写', async () => {
    const menus = [{ key: 'home', icon: 'menu-icons/workspace.svg' }];
    const next = await cacheMenuIcons({ app: { port: 1 }, menus, resolveFileUrl: async () => '/x' });
    expect(next[0].icon).to.equal('menu-icons/workspace.svg');
  });

  it('resolveFileUrl 返回 OSS 绝对链时不写入 icon，只保留 iconSvg', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><path fill="#000" d="M0 0h1v1H0z"/></svg>');
    const server = await new Promise(resolve => {
      const s = http.createServer((req, res) => {
        if (req.url === '/menu-icons/workspace.svg') {
          res.writeHead(200, { 'content-type': 'image/svg+xml' });
          return res.end(svg);
        }
        res.writeHead(404);
        res.end();
      });
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const menus = await cacheMenuIcons({
      app: { name: 'on-boarding', kind: 'linked', options: { baseUrl: `http://127.0.0.1:${port}` } },
      menus: [{ key: 'workspace', icon: 'menu-icons/workspace.svg' }],
      saveIconFile: async () => 'file-oss',
      resolveFileUrl: async () => 'https://oss.example/on-boarding/dead.svg?OSSAccessKeyId=test&Expires=1&Signature=x'
    });
    expect(menus[0].icon).to.equal('menu-icons/workspace.svg');
    expect(menus[0].iconSvg).to.include('fill="currentColor"');
    expect(menus[0].iconSvg).to.not.include('#000');
    await new Promise(resolve => server.close(resolve));
  });

  it('menuIconsUnstable 只把没有 iconSvg 的 http(s) 绝对链视为不稳定', () => {
    expect(menuIconsUnstable([{ icon: 'https://oss.example/a.svg?Expires=1' }])).to.equal(true);
    expect(menuIconsUnstable([{ icon: 'https://oss.example/a.svg', iconSvg: '<svg fill="currentColor"/>' }])).to.equal(false);
    expect(menuIconsUnstable([{ icon: '/api/v1/static/file-id/1?filename=a.svg' }])).to.equal(false);
    expect(menuIconsUnstable([{ icon: 'menu-icons/a.svg', children: [{ icon: 'http://cdn.example/b.svg' }] }])).to.equal(true);
  });

  it('应用挂了后仍可用上一份已改写的 file-manager URL（不经网关）', () => {
    const cached = '/api/v1/static/file/abc.svg?filename=workspace.svg';
    const menus = [{ key: 'home', icon: cached }];
    expect(collectRelativeIcons(menus)).to.deep.equal([]);
    expect(menus[0].icon.startsWith('/api/')).to.equal(true);
  });
});
