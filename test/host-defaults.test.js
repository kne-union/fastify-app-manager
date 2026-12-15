const { expect } = require('chai');
const createKneHostOptions = require('../host');

describe('createKneHostOptions', () => {
  const createFastify = ({ tenantAdmin = false, permissions = ['on-boarding:view'], tenantCodes = ['on-boarding'], modules = [{ code: 'on-boarding' }] } = {}) => {
    const kv = new Map();
    return {
      id: 'req-1',
      KVCache: {
        get: async key => (kv.has(key) ? kv.get(key) : null),
        set: async (key, value) => {
          kv.set(key, value);
        }
      },
      tenant: {
        permissions: { modules },
        authenticate: {
          tenantUser: async request => {
            request.tenantUserInfo = {
              id: 'tu1',
              tenantId: 't1',
              getDataValue: key => {
                if (key === 'permissions') return permissions;
                if (key === 'roleDetails') return [];
                if (key === 'roles') return [];
                return null;
              }
            };
          }
        },
        services: {
          user: {
            resolveIsTenantAdmin: async () => tenantAdmin
          },
          permission: {
            tenantLevelList: async () => ({ codes: tenantCodes })
          }
        },
        models: {
          tenant: {
            count: async () => 1
          }
        },
        setPermissionSource: () => {},
        removePermissionSource: () => {}
      },
      account: {
        authenticate: {
          user: async request => {
            request.userInfo = { id: 'u1' };
          }
        },
        services: {
          admin: {
            checkIsSuperAdmin: async () => true
          }
        }
      },
      fileManager: {
        options: { namespace: 'default', prefix: '/api/v1/static' },
        models: {
          fileRecord: {
            findOne: async () => null
          }
        },
        services: {
          fileRecord: {
            getFileBlob: async () => ({ buffer: Buffer.from('x') }),
            getFileInstance: async () => ({ filename: 'icon.svg' }),
            uploadToFileSystem: async () => ({ id: 'file-1' })
          }
        }
      }
    };
  };

  it('flattens oidc helpers and keeps explicit overrides', () => {
    const fastify = createFastify();
    const opts = createKneHostOptions(fastify, {
      oidc: {
        getServiceToken: async () => 'ops',
        getOpenApiToken: async () => 'docs',
        issueUserAccessToken: async () => 'user',
        signPlatformAssertion: async () => 'assert',
        ensureLinkedRegistration: async () => {},
        systemEnvKeys: ['OIDC_ISSUER'],
        resolveSystemEnv: async () => ({}),
        onAppRemoved: async () => {}
      },
      portMin: 4100,
      canUseApp: async () => false
    });
    expect(opts.getOpsServiceToken).to.be.a('function');
    expect(opts.getOpenApiToken).to.be.a('function');
    expect(opts.portMin).to.equal(4100);
    expect(opts.canUseApp).to.be.a('function');
  });

  it('caches tenant context via KVCache and allows app by permission', async () => {
    const fastify = createFastify();
    const opts = createKneHostOptions(fastify, {});
    const request = { id: 'r-1' };
    const first = await opts.getTenantId({ request });
    expect(first).to.equal('t1');
    // second call hits cache (authenticate would still work; assert canUseApp path)
    const verdict = await opts.canUseApp({ app: { name: 'on-boarding' }, request });
    expect(verdict).to.deep.equal({ tenantId: 't1' });
    const menus = await opts.filterCenterMenus({
      menus: [
        { path: '/a', permissionCode: 'on-boarding:view' },
        { path: '/b', permissionCode: 'other:view' }
      ],
      app: { name: 'on-boarding' },
      request
    });
    expect(menus.map(item => item.path)).to.deep.equal(['/a']);
  });

  it('requires KVCache', async () => {
    const fastify = createFastify();
    delete fastify.KVCache;
    const opts = createKneHostOptions(fastify, {});
    let err;
    try {
      await opts.getTenantId({ request: { id: 'x' } });
    } catch (e) {
      err = e;
    }
    expect(err).to.be.an('Error');
    expect(err.message).to.match(/fastify-kv-cache/);
  });

  it('saveIconFile：同内容 md5 已存在则复用 uuid，不重复 upload', async () => {
    const crypto = require('node:crypto');
    const buffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const hash = crypto.createHash('md5').update(buffer).digest('hex');
    let uploaded = 0;
    let findWhere = null;
    const fastify = createFastify();
    fastify.fileManager.models.fileRecord.findOne = async ({ where }) => {
      findWhere = where;
      return { uuid: 'existing-uuid', hash };
    };
    fastify.fileManager.services.fileRecord.uploadToFileSystem = async () => {
      uploaded += 1;
      return { id: 'new-uuid' };
    };
    const opts = createKneHostOptions(fastify, {});
    const id = await opts.saveIconFile({ buffer, filename: 'product.svg', mimetype: 'image/svg+xml' });
    expect(id).to.equal('existing-uuid');
    expect(uploaded).to.equal(0);
    expect(findWhere).to.deep.equal({ hash, namespace: 'default' });
  });

  it('saveIconFile：无同 hash 记录时才 upload', async () => {
    let uploaded = 0;
    const fastify = createFastify();
    fastify.fileManager.models.fileRecord.findOne = async () => null;
    fastify.fileManager.services.fileRecord.uploadToFileSystem = async ({ file }) => {
      uploaded += 1;
      expect(file.filename).to.equal('dashboard.svg');
      return { id: 'fresh-uuid' };
    };
    const opts = createKneHostOptions(fastify, {});
    const id = await opts.saveIconFile({
      buffer: Buffer.from('png-bytes'),
      filename: 'dashboard.svg',
      mimetype: 'image/svg+xml'
    });
    expect(id).to.equal('fresh-uuid');
    expect(uploaded).to.equal(1);
  });
});
