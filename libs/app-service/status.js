const { readLastLines } = require('../utils/logFiles');
const { createDeployProgress } = require('../utils/deployProgress');
const pm2Util = require('../utils/pm2');
const { isLinked } = require('../utils/appKind');

const registerStatus = ctx => {
  const { fastify, options, models, httpError, getByName, toPublicApp, currentLogFile } = ctx;

  const healthCheck = async (port, { timeoutMs, intervalMs, healthPath }) => {
    const started = Date.now();
    const url = `http://${options.upstreamHost}:${port}${healthPath || '/'}`;
    while (Date.now() - started < timeoutMs) {
      try {
        const res = await fetch(url, { method: 'GET' });
        if (res.status >= 200 && res.status < 500) {
          return true;
        }
      } catch (e) {
        // retry
      }
      await new Promise(r => setTimeout(r, intervalMs));
    }
    return false;
  };

  const getPm2ProcessStatus = async pm2Name => {
    try {
      const list = await pm2Util.describe(pm2Name);
      const proc = list?.[0];
      return proc?.pm2_env?.status || null;
    } catch (e) {
      return null;
    }
  };

  /** 同一 app 并发同步合并为一次，避免 restart/reconcile 竞态 */
  const statusSyncInflight = new Map();

  const pruneDeployRecords = async appName => {
    const stale = await models.appDeploy.findAll({
      where: { appName },
      attributes: ['id'],
      order: [['createdAt', 'DESC']],
      offset: options.deployRecordKeep
    });
    if (stale.length) {
      await models.appDeploy.destroy({ where: { id: stale.map(row => row.id) } });
    }
  };

  const persistDeploy = async state => {
    const values = {
      appName: state.name,
      progressId: state.progressId,
      versionId: state.versionId,
      version: state.version,
      source: state.source,
      status: state.status,
      step: state.step,
      message: state.message,
      events: state.events,
      log: state.logs.join('\n'),
      startedAt: state.startedAt,
      finishedAt: state.finishedAt
    };
    const record = await models.appDeploy.findOne({ where: { progressId: state.progressId } });
    if (record) {
      await record.update(values);
      return;
    }
    await models.appDeploy.create(values);
    await pruneDeployRecords(state.name);
  };

  const deployProgress = createDeployProgress({
    persist: persistDeploy,
    logMaxLines: options.deployLogMaxLines,
    onPersistError: (err, state) => fastify.log.warn({ err, app: state.name, progressId: state.progressId }, 'persist deploy record failed')
  });

  const tailLines = (lines, n) => (n > 0 && lines.length > n ? lines.slice(-n) : lines);

  /** 部署记录：进程内仍在跟踪的以内存为准（日志更新），否则读库 */
  const toDeployRecord = (row, { withLog = false, logLines = 0 } = {}) => {
    const memory = deployProgress.snapshot(row.appName);
    const live = memory && memory.progressId === row.progressId ? memory : null;
    const base = live || {
      name: row.appName,
      progressId: row.progressId,
      versionId: row.versionId,
      version: row.version,
      source: row.source,
      status: row.status,
      step: row.step,
      message: row.message,
      startedAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
      finishedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
      events: Array.isArray(row.events) ? row.events : []
    };
    const record = Object.assign({}, base, { name: row.appName });
    if (!withLog) {
      delete record.events;
      return record;
    }
    const lines = live ? deployProgress.logsOf(row.appName, row.progressId) || [] : row.log ? row.log.split('\n') : [];
    return Object.assign(record, { logTotalLines: lines.length, log: tailLines(lines, logLines).join('\n') });
  };

  const deployList = async ({ name, perPage = 20, currentPage = 1 } = {}) => {
    const app = await getByName(name);
    const { rows, count } = await models.appDeploy.findAndCountAll({
      where: { appName: app.name },
      attributes: { exclude: ['log', 'events'] },
      offset: perPage * (currentPage - 1),
      limit: perPage,
      order: [['createdAt', 'DESC']]
    });
    return { pageData: rows.map(row => toDeployRecord(row)), totalCount: count };
  };

  /** progressId 为空取最近一次；logLines 为 0 返回全部已保存日志 */
  const deployDetail = async ({ name, progressId, logLines = 0 } = {}) => {
    const app = await getByName(name);
    const where = { appName: app.name };
    if (progressId) {
      where.progressId = progressId;
    }
    let row = await models.appDeploy.findOne({ where, order: [['createdAt', 'DESC']] });
    const memory = deployProgress.snapshot(app.name);
    // 刚开始的部署可能还没落库
    if (memory && (progressId ? memory.progressId === progressId : !row || row.progressId !== memory.progressId)) {
      row = { appName: app.name, progressId: memory.progressId };
    }
    if (!row) {
      httpError(404, 'deploy record not found');
    }
    return toDeployRecord(row, { withLog: true, logLines: Number(logLines) || 0 });
  };

  const lastDeployment = async name => {
    const row = await models.appDeploy.findOne({ where: { appName: name }, attributes: { exclude: ['log', 'events'] }, order: [['createdAt', 'DESC']] });
    return row ? toDeployRecord(row) : null;
  };

  /** 父进程重启后，内存里的部署进度已丢失：库里仍 running 的记录无法再结束，标记为中断 */
  const markInterruptedDeploys = async () => {
    const rows = await models.appDeploy.findAll({ where: { status: 'running' } });
    for (const row of rows) {
      if (deployProgress.active(row.appName)?.progressId === row.progressId) {
        continue;
      }
      const at = new Date();
      const message = 'deploy interrupted: app manager restarted';
      await row.update({
        status: 'failed',
        message,
        finishedAt: at,
        events: (Array.isArray(row.events) ? row.events : []).concat({ progressId: row.progressId, step: row.step || 'package', status: 'error', detail: null, message, at: at.toISOString() }),
        log: [row.log, `${at.toISOString()} ${message}`].filter(Boolean).join('\n')
      });
    }
    return rows.length;
  };

  /** 就绪阶段收尾：失败时把进程错误日志末尾写进部署日志，便于定位启动失败 */
  const settleDeployReady = async (app, progress, result) => {
    if (result?.status === 'running') {
      progress.report('ready', 'done');
      return;
    }
    try {
      const lines = await readLastLines(currentLogFile(app, 'err'), options.deployErrorLogTailLines, { timezone: options.logTimezone });
      if (lines.length) {
        progress.log(`---- ${app.name} err.log (last ${lines.length} lines) ----`);
        lines.forEach(item => progress.log(item.content));
      }
    } catch (e) {
      progress.log(`read err.log failed: ${e.message}`);
    }
    progress.report('ready', 'error', { message: result?.message || result?.status || null });
  };

  /**
   * 根据 PM2 真实进程状态 + HTTP 健康检查，异步写回 DB status。
   * @param {string|number} appId
   * @param {{ recoverIfMissing?: boolean }} [opts] recoverIfMissing：DB 期望在跑但进程不在时尝试 startProcess
   */
  const syncRealStatus = async (appId, { recoverIfMissing = false, beforeTables } = {}) => {
    const key = String(appId);
    if (statusSyncInflight.has(key)) {
      return statusSyncInflight.get(key);
    }
    const run = (async () => {
      const app = await models.app.findByPk(appId);
      if (!app) {
        return null;
      }
      if (isLinked(app)) {
        // linked 无 PM2：状态来自远程健康检查与权限同步
        await fastify[options.name].services.link.syncOne(app);
        return toPublicApp(await models.app.findByPk(appId));
      }
      try {
        let pm2Status = await getPm2ProcessStatus(app.pm2Name);

        if ((!pm2Status || pm2Status === 'stopped' || pm2Status === 'stopping') && recoverIfMissing && app.currentVersionId) {
          try {
            await ctx.startProcess(app);
            pm2Status = (await getPm2ProcessStatus(app.pm2Name)) || 'online';
          } catch (e) {
            await app.update({ status: 'error', message: e.message });
            return toPublicApp(app);
          }
        }

        if (!pm2Status || pm2Status === 'stopped' || pm2Status === 'stopping') {
          if (app.status !== 'stopped' && app.status !== 'idle') {
            await app.update({ status: 'stopped', message: null });
          }
          return toPublicApp(await models.app.findByPk(appId));
        }

        if (pm2Status === 'errored') {
          await app.update({ status: 'error', message: 'pm2 process errored' });
          return toPublicApp(await models.app.findByPk(appId));
        }

        // online / launching / waiting 等：探测 HTTP 就绪
        const ok = await healthCheck(app.port, {
          timeoutMs: options.healthCheckTimeoutMs,
          intervalMs: options.healthCheckIntervalMs,
          healthPath: options.healthCheckPath
        });
        if (ok) {
          await app.update({ status: 'running', message: null });
          try {
            const fresh = await models.app.findByPk(appId);
            const dbops = fastify[options.name].services.dbops;
            await dbops.claimOwnedTablesByPrefix(fresh);
            if (Array.isArray(beforeTables)) {
              const afterTables = await dbops.withSequelize(fresh, sequelize => dbops.listAllTables(sequelize));
              await fresh.reload();
              await dbops.mergeOwnedTablesFromDiff(fresh, beforeTables, afterTables);
            }
          } catch (e) {
            fastify.log.warn({ err: e, appId }, 'claim owned tables after ready failed');
          }
          // 运行后拉取子应用声明的菜单快照，失败只记日志，不影响就绪
          try {
            const menuApp = await models.app.findByPk(appId);
            await fastify[options.name].services.menu.refresh(menuApp);
          } catch (e) {
            fastify.log.warn({ err: e, appId }, 'refresh app menus after ready failed');
          }
        } else {
          const again = await getPm2ProcessStatus(app.pm2Name);
          if (again === 'errored') {
            await app.update({ status: 'error', message: 'pm2 process errored' });
          } else if (again === 'online' || again === 'launching') {
            await app.update({ status: 'error', message: 'health check timeout' });
          } else {
            await app.update({ status: 'stopped', message: 'process not online after health check' });
          }
        }
        return toPublicApp(await models.app.findByPk(appId));
      } catch (e) {
        await app.update({ status: 'error', message: e.message });
        return toPublicApp(await models.app.findByPk(appId));
      }
    })().finally(() => {
      statusSyncInflight.delete(key);
    });
    statusSyncInflight.set(key, run);
    return run;
  };

  const snapshotTablesSafe = async app => {
    try {
      const dbops = fastify[options.name].services.dbops;
      return await dbops.withSequelize(app, sequelize => dbops.listAllTables(sequelize));
    } catch (e) {
      return [];
    }
  };

  const finishDeployAsync = async appId => syncRealStatus(appId, { recoverIfMissing: false });

  const scheduleStatusSync = (appId, { onSettled, ...opts } = {}) => {
    setImmediate(() => {
      syncRealStatus(appId, opts)
        .catch(err => {
          fastify.log.warn({ err, appId }, 'syncRealStatus failed');
          return { status: 'error', message: err.message };
        })
        .then(result => onSettled && onSettled(result));
    });
  };

  const syncStatus = async ({ name, recoverIfMissing = false } = {}) => {
    const app = await getByName(name);
    return syncRealStatus(app.id, { recoverIfMissing });
  };

  const syncAllStatuses = async ({ recoverIfMissing = true, excludeIds = [] } = {}) => {
    const apps = await models.app.findAll({
      where: {
        status: ['running', 'deploying', 'stopped', 'error']
      }
    });
    const excluded = new Set(excludeIds.map(String));
    const results = [];
    for (const app of apps) {
      if (excluded.has(String(app.id)) || isLinked(app)) {
        continue;
      }
      const shouldRecover = recoverIfMissing && (app.status === 'running' || app.status === 'deploying');
      results.push(await syncRealStatus(app.id, { recoverIfMissing: shouldRecover }));
    }
    return results.filter(Boolean);
  };

  ctx.deployProgress = deployProgress;
  ctx.scheduleStatusSync = scheduleStatusSync;
  ctx.settleDeployReady = settleDeployReady;
  ctx.snapshotTablesSafe = snapshotTablesSafe;
  ctx.getDeployProgress = () => deployProgress;
  ctx.waitDeployProgress = ({ name, progressId, timeoutMs }) => deployProgress.wait(name, progressId, { timeoutMs });
  Object.assign(ctx, {
    syncStatus,
    syncAllStatuses,
    deployList,
    deployDetail,
    lastDeployment,
    markInterruptedDeploys,
    settleDeployReady
  });
};

module.exports = registerStatus;
