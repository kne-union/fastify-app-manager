const path = require('node:path');
const { mergeEnv, omitSystemEnv, isSecretKey, SECRET_MASK, SYSTEM_ENV_KEYS, DB_CONNECTION_KEYS, DB_DEDICATED_KEY } = require('../utils/env');
const { validateEnv, ENV_SCHEMA_FILE } = require('../utils/envSchema');
const { isLinked } = require('../utils/appKind');

const registerEnv = ctx => {
  const { fastify, options, models, httpError, getByName, resolveSecretEnvKeys, getVersionEnvSchema } = ctx;

  /** 子进程最终环境变量：宿主透传 → 托管库 → 应用变量 → PORT → resolveSystemEnv；顺带持久化表前缀与系统变量 */
  const buildProcessEnv = async (app, version) => {
    const serverDir = path.join(version.artifactPath, 'server');
    const env = mergeEnv({
      passthroughEnvKeys: options.passthroughEnvKeys,
      appEnv: app.env,
      port: app.port,
      defaultAppDb: options.defaultAppDb,
      appName: app.name
    });

    // Persist injected shared-DB table prefix so claim/UI see the same value
    if (env.DB_TABLE_PREFIX && app.env?.DB_TABLE_PREFIX !== env.DB_TABLE_PREFIX) {
      await app.update({
        env: Object.assign({}, app.env || {}, { DB_TABLE_PREFIX: env.DB_TABLE_PREFIX })
      });
      await app.reload();
    }

    if (typeof options.resolveSystemEnv === 'function') {
      const systemEnv = await options.resolveSystemEnv({ app, version, serverDir, upstreamUrl: `http://${options.upstreamHost}:${app.port}` });
      const injectedKeys = [];
      if (systemEnv && typeof systemEnv === 'object') {
        const persisted = {};
        for (const [key, value] of Object.entries(systemEnv)) {
          if (value == null) {
            continue;
          }
          env[key] = String(value);
          injectedKeys.push(key);
          if ((options.systemEnvKeys || []).includes(key) && app.env?.[key] !== env[key]) {
            persisted[key] = env[key];
          }
        }
        if (Object.keys(persisted).length) {
          await app.update({ env: Object.assign({}, app.env || {}, persisted) });
          await app.reload();
        }
      }
      // 记下本次由系统注入的键，供环境变量声明接口隐藏（如未配置 ORIGIN 时由宿主补上的值）
      const recorded = app.options?.injectedEnvKeys || [];
      if (recorded.length !== injectedKeys.length || recorded.some(key => !injectedKeys.includes(key))) {
        await app.update({ options: Object.assign({}, app.options || {}, { injectedEnvKeys: injectedKeys }) });
        await app.reload();
      }
    }
    return env;
  };

  const envSchemaMissingError = () => {
    const err = new Error(`该版本缺少 server/${ENV_SCHEMA_FILE}，请补充后重新上传`);
    err.envErrors = [];
    return err;
  };

  /** 按版本的 env.schema.json 校验最终环境变量，不通过时抛错（err.envErrors 为 [{ key, message }]） */
  const assertEnvValid = async (app, version, env) => {
    const schema = await getVersionEnvSchema(version);
    if (!schema) {
      throw envSchemaMissingError();
    }
    const errors = validateEnv(schema, env);
    if (errors.length) {
      const injected = listInjectedEnvKeys(app);
      const detail = errors.map(({ key, message }) => `${key}${injected.has(key) ? '（应用中心注入）' : ''} ${message}`).join('；');
      const err = new Error(`环境变量不符合 ${ENV_SCHEMA_FILE}：${detail}`);
      err.envErrors = errors;
      throw err;
    }
  };

  /** 应用中心自动注入或在其它页签维护的变量名：环境变量管理中不展示 */
  const listInjectedEnvKeys = app =>
    new Set([
      'PORT',
      ...SYSTEM_ENV_KEYS,
      ...(options.systemEnvKeys || []),
      ...(options.passthroughEnvKeys || []),
      // 托管库连接由宿主注入，自有库在数据页签配置
      ...DB_CONNECTION_KEYS,
      DB_DEDICATED_KEY,
      ...(app.options?.injectedEnvKeys || [])
    ]);

  const resolveDeclarationVersion = async (app, versionId) => {
    if (versionId) {
      const ver = await models.appVersion.findByPk(versionId);
      if (!ver || ver.appName !== app.name) {
        httpError(404, 'version not found');
      }
      return ver;
    }
    if (app.currentVersionId) {
      const ver = await models.appVersion.findByPk(app.currentVersionId);
      if (ver) {
        return ver;
      }
    }
    return models.appVersion.findOne({ where: { appName: app.name }, order: [['createdAt', 'DESC']] });
  };

  /**
   * 环境变量声明：declared 为 schema 中需要用户填写的变量，others 为已配置但未声明的变量；
   * 两者都不含应用中心注入的变量，密钥值掩码
   */
  const getEnvDeclaration = async ({ name, versionId } = {}) => {
    const app = await getByName(name);
    if (isLinked(app)) {
      return fastify[options.name].services.link.proxy.env(app);
    }
    const ver = await resolveDeclarationVersion(app, versionId);
    const schema = ver ? await getVersionEnvSchema(ver) : null;
    const injected = listInjectedEnvKeys(app);
    const appEnv = omitSystemEnv(app.env || {}, options.systemEnvKeys);
    const secretOpts = Object.assign({}, options, { secretEnvKeys: resolveSecretEnvKeys(app) });
    const isSecret = (key, prop) => !!prop?.writeOnly || isSecretKey(key, options.secretEnvKeyPattern, secretOpts.secretEnvKeys);
    const maskValue = (key, prop) => {
      const value = appEnv[key];
      if (value == null || value === '') {
        return null;
      }
      return isSecret(key, prop) ? SECRET_MASK : value;
    };

    const properties = schema?.properties || {};
    const required = new Set(schema?.required || []);
    const errorMap = new Map();
    if (schema) {
      const previewEnv = mergeEnv({
        passthroughEnvKeys: options.passthroughEnvKeys,
        appEnv: app.env,
        port: app.port,
        defaultAppDb: options.defaultAppDb,
        appName: app.name
      });
      validateEnv(schema, previewEnv)
        .filter(item => !injected.has(item.key))
        .forEach(item => errorMap.set(item.key, item.message));
    }

    const declared = Object.entries(properties)
      .filter(([key]) => !injected.has(key))
      .map(([key, prop]) => ({
        key,
        type: prop?.type || null,
        required: required.has(key),
        default: prop?.default === undefined ? null : prop.default,
        description: prop?.description || prop?.title || null,
        enum: Array.isArray(prop?.enum) ? prop.enum : null,
        secret: isSecret(key, prop),
        configured: appEnv[key] != null && appEnv[key] !== '',
        value: maskValue(key, prop),
        error: errorMap.get(key) || null
      }));

    const others = Object.keys(appEnv)
      .filter(key => !injected.has(key) && !Object.prototype.hasOwnProperty.call(properties, key))
      .map(key => ({ key, secret: isSecret(key), value: maskValue(key) }));

    return {
      name: app.name,
      versionId: ver ? String(ver.id) : null,
      version: ver ? ver.version : null,
      hasSchema: !!schema,
      valid: !!schema && errorMap.size === 0,
      declared,
      others
    };
  };

  Object.assign(ctx, {
    buildProcessEnv,
    assertEnvValid,
    getEnvDeclaration,
    listInjectedEnvKeys
  });
};

module.exports = registerEnv;
