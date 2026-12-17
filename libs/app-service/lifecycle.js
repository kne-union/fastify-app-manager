const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('fs-extra');
const { mergeEnv } = require('../utils/env');
const { ensureLogFiles } = require('../utils/logFiles');
const { injectEntryHtml } = require('../utils/entryInject');
const { runSqlMigrations, MIGRATION_ACTIONS } = require('../utils/migrate');
const pm2Util = require('../utils/pm2');
const { isLinked, assertNotLinked } = require('../utils/appKind');

const registerLifecycle = ctx => {
  const {
    fastify,
    options,
    models,
    httpError,
    getByName,
    toPublicApp,
    mountPrefix,
    buildProcessEnv,
    assertEnvValid,
    materializeArtifact,
    linkCurrent,
    pruneVersionArtifacts,
    deployProgress,
    scheduleStatusSync,
    settleDeployReady,
    snapshotTablesSafe
  } = ctx;

  const startProcess = async (app, { env: preparedEnv } = {}) => {
    const version = await models.appVersion.findByPk(app.currentVersionId);
    if (!version) {
      throw new Error('current version missing');
    }
    const serverDir = path.join(version.artifactPath, 'server');
    const env = preparedEnv || (await buildProcessEnv(app, version));
    await assertEnvValid(app, version, env);
    const { outFile, errFile } = await ensureLogFiles(app.rootPath);

    const pathBase = mountPrefix(app.name);
    // Domain-first: inject `/` so custom Host SPA works; path mode then relies on gateway rewrite fallback.
    // Path-only: inject `/app/{name}` so runtime* matches strip-prefix gateway.
    const publicUrl = app.domain ? '/' : pathBase;
    await injectEntryHtml({
      buildDir: path.join(serverDir, 'build'),
      appName: app.name,
      publicUrl,
      apiUrl: publicUrl
    });

    await pm2Util.startApp({
      pm2Name: app.pm2Name,
      cwd: serverDir,
      env,
      pm2Defaults: options.pm2Defaults,
      pm2Config: app.pm2Config,
      outFile,
      errorFile: errFile
    });
  };

  const deploy = async ({ name, versionId, version, runMigration = true, migrations, progressId }) => {
    const app = await getByName(name);
    assertNotLinked(app, '部署');
    let ver = null;
    if (versionId) {
      ver = await models.appVersion.findByPk(versionId);
    } else if (version) {
      ver = await models.appVersion.findOne({ where: { appName: name, version } });
    }
    if (!ver || ver.appName !== name) {
      httpError(404, 'version not found');
    }

    // 判断与登记之间不能有 await，否则并发请求会同时通过
    const running = deployProgress.active(app.name);
    if (running) {
      httpError(409, `app ${app.name} is deploying version ${running.version}`);
    }
    const progress = deployProgress.begin(app.name, progressId || crypto.randomUUID(), { versionId: String(ver.id), version: ver.version });
    let step = 'package';
    progress.report(step, 'running');
    try {
      await materializeArtifact(app, ver, { onProgress: detail => progress.report('package', 'running', { detail }), onLog: progress.log });
    } catch (e) {
      progress.report(step, 'error', { message: e.message });
      httpError(400, e.message);
    }
    progress.report(step, 'done');

    // 变量不合规时不切换版本、不执行迁移、不启动进程
    step = 'env';
    progress.report(step, 'running');
    let processEnv;
    try {
      processEnv = await buildProcessEnv(app, ver);
      await assertEnvValid(app, ver, processEnv);
    } catch (e) {
      progress.report(step, 'error', { message: e.message });
      httpError(400, e.message);
    }
    progress.report(step, 'done');

    try {
      await app.update({
        status: 'deploying',
        currentVersionId: String(ver.id),
        message: null
      });

      await linkCurrent(app, ver.artifactPath);

      step = 'migrate';
      if (runMigration && options.migrateBeforeStart && ver.hasMigration) {
        progress.report(step, 'running');
        const env = mergeEnv({
          passthroughEnvKeys: options.passthroughEnvKeys,
          appEnv: app.env,
          port: app.port,
          defaultAppDb: options.defaultAppDb,
          appName: app.name
        });
        const dbops = fastify[options.name].services.dbops;
        let beforeTables = [];
        try {
          beforeTables = await dbops.withSequelize(app, async sequelize => dbops.listAllTables(sequelize));
        } catch (e) {
          beforeTables = [];
        }
        const actions = {};
        for (const item of Array.isArray(migrations) ? migrations : []) {
          if (item?.name && MIGRATION_ACTIONS.includes(item.action)) {
            actions[item.name] = item.action;
          }
        }
        await runSqlMigrations({
          serverDir: path.join(ver.artifactPath, 'server'),
          sqlPath: ver.migrationPath || options.sqlPath,
          env,
          Sequelize: fastify.sequelize.Sequelize,
          actions
        });
        try {
          const afterTables = await dbops.withSequelize(app, async sequelize => dbops.listAllTables(sequelize));
          await app.reload();
          await dbops.mergeOwnedTablesFromDiff(app, beforeTables, afterTables);
        } catch (e) {
          // ignore ownership merge failures
        }
        progress.report(step, 'done');
      } else {
        progress.report(step, 'skipped');
      }

      if (runMigration === false) {
        // child may honor RUN_SQL_ON_SYNC
        processEnv.RUN_SQL_ON_SYNC = 'false';
      }

      step = 'start';
      progress.report(step, 'running');
      const beforeForReady = await snapshotTablesSafe(app);
      await startProcess(app, { env: processEnv });
      progress.report(step, 'done');
      step = 'ready';
      progress.report(step, 'running');
      scheduleStatusSync(app.id, {
        beforeTables: beforeForReady,
        onSettled: result =>
          settleDeployReady(app, progress, result).catch(err => {
            fastify.log.warn({ err, app: app.name }, 'settle deploy ready failed');
            if (!progress.finished()) {
              progress.report('ready', 'error', { message: err.message });
            }
          })
      });
      await pruneVersionArtifacts(app).catch(err => fastify.log.warn({ err, app: app.name }, 'prune version artifacts failed'));
      return {
        name: app.name,
        status: 'deploying',
        versionId: String(ver.id),
        progressId: progress.progressId,
        port: app.port,
        pathUrl: `${mountPrefix(app.name)}/`,
        domain: app.domain
      };
    } catch (e) {
      progress.report(step, 'error', { message: e.message });
      await app.update({ status: 'error', message: e.message });
      httpError(400, e.message);
    }
  };

  const stop = async ({ name }) => {
    const app = await getByName(name);
    assertNotLinked(app, '停止');
    try {
      await pm2Util.stopApp(app.pm2Name);
    } catch (e) {
      // ignore if not running
    }
    await app.update({ status: 'stopped' });
    return toPublicApp(app);
  };

  /** 启动 / 重启前先按 schema 校验，不通过直接报错，不改动正在运行的进程与状态 */
  const prepareStartEnv = async app => {
    const version = app.currentVersionId ? await models.appVersion.findByPk(app.currentVersionId) : null;
    if (!version) {
      httpError(400, 'no version deployed');
    }
    const env = await buildProcessEnv(app, version);
    try {
      await assertEnvValid(app, version, env);
    } catch (e) {
      httpError(400, e.message);
    }
    return env;
  };

  const start = async ({ name }) => {
    const app = await getByName(name);
    assertNotLinked(app, '启动');
    const env = await prepareStartEnv(app);
    await app.update({ status: 'deploying', message: null });
    try {
      const beforeTables = await snapshotTablesSafe(app);
      await startProcess(app, { env });
      scheduleStatusSync(app.id, { beforeTables });
      return toPublicApp(await getByName(name));
    } catch (e) {
      await app.update({ status: 'error', message: e.message });
      httpError(400, e.message);
    }
  };

  const restart = async ({ name }) => {
    const app = await getByName(name);
    assertNotLinked(app, '重启');
    const env = await prepareStartEnv(app);
    await app.update({ status: 'deploying', message: null });
    try {
      const beforeTables = await snapshotTablesSafe(app);
      // Always startProcess so env (incl. DB_TABLE_PREFIX) is refreshed; pm2.restart keeps stale env
      try {
        await pm2Util.stopApp(app.pm2Name);
      } catch (e) {
        // ignore if not running
      }
      await startProcess(app, { env });
      scheduleStatusSync(app.id, { beforeTables });
      return toPublicApp(await getByName(name));
    } catch (e) {
      await app.update({ status: 'error', message: e.message });
      httpError(400, e.message);
    }
  };

  const remove = async ({ name, exportBeforeRemove = true, cleanupData = true, allowRemoveIfCleanupIncomplete = false, force = false, removeSqliteFile = false } = {}) => {
    const app = await getByName(name);
    const linked = isLinked(app);
    if (!linked && app.pm2Name) {
      try {
        await pm2Util.deleteProcess(app.pm2Name);
      } catch (e) {
        // ignore
      }
    }

    const dbops = fastify[options.name].services.dbops;
    let exportResult = null;
    let cleanupResult = null;

    if (!linked && exportBeforeRemove && !force) {
      exportResult = await dbops.exportData({ name });
    }

    if (!linked && cleanupData) {
      cleanupResult = await dbops.cleanup({ name, removeSqliteFile });
      if (cleanupResult.manualRequired && !allowRemoveIfCleanupIncomplete) {
        return {
          removed: false,
          reason: 'cleanup incomplete; execute returned sql or pass allowRemoveIfCleanupIncomplete=true',
          export: exportResult,
          cleanup: cleanupResult
        };
      }
    }

    const snapshot = app.toJSON();
    await models.appVersion.destroy({ where: { appName: name } });
    await models.appOpenApiRecord.destroy({ where: { appName: name }, force: true });
    await models.appTenantDisplay.destroy({ where: { appName: name }, force: true });
    if (!linked && app.rootPath) {
      await fs.remove(app.rootPath).catch(() => {});
    }
    deployProgress.clear(app.name);
    await app.destroy();
    if (typeof options.onAppRemoved === 'function') {
      try {
        await options.onAppRemoved({ app: snapshot });
      } catch (e) {
        fastify.log.warn({ err: e, appName: name }, 'onAppRemoved hook failed');
      }
    }
    if (linked && typeof options.onPermissionsRemoved === 'function') {
      try {
        await options.onPermissionsRemoved({ app: snapshot, sourceKey: `app:${name}` });
      } catch (e) {
        fastify.log.warn({ err: e, appName: name }, 'onPermissionsRemoved hook failed');
      }
    }
    return {
      removed: true,
      export: exportResult,
      cleanup: cleanupResult
    };
  };

  ctx.startProcess = startProcess;
  Object.assign(ctx, { deploy, start, stop, restart, remove });
};

module.exports = registerLifecycle;
