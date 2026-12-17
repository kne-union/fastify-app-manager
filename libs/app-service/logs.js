const path = require('node:path');
const fs = require('fs-extra');
const { readLogTail, readLastLines, appendLog, countLines } = require('../utils/logFiles');
const { currentFileName, isCurrentFileName, resolveLogFile, listLogFiles } = require('../utils/logRotate');
const { toIsoInTz, convertLogText } = require('../utils/logTime');
const { isLinked, assertNotLinked } = require('../utils/appKind');

const registerLogs = ctx => {
  const { fastify, options, models, httpError, getByName, getLogHub } = ctx;

  const logsDirOf = app => path.join(app.rootPath, 'logs');
  const currentLogFile = (app, stream) => path.join(logsDirOf(app), currentFileName(stream));

  const resolveExistingLogFile = async (app, fileName) => {
    let filePath;
    try {
      filePath = resolveLogFile(logsDirOf(app), fileName);
    } catch (e) {
      httpError(400, e.message);
    }
    if (!(await fs.pathExists(filePath))) {
      httpError(404, `log file ${fileName} not found`);
    }
    return filePath;
  };

  const logs = async ({ name, stream = 'out', file, perPage = 100, currentPage = 1, beforeLine } = {}) => {
    const app = await getByName(name);
    if (isLinked(app)) {
      return fastify[options.name].services.link.proxy.logs(app, { stream, file, perPage, currentPage, beforeLine });
    }
    const filePath = file ? await resolveExistingLogFile(app, file) : currentLogFile(app, stream);
    return readLogTail(filePath, { perPage, currentPage, beforeLine, timezone: options.logTimezone });
  };

  const logFiles = async ({ name }) => {
    const app = await getByName(name);
    if (isLinked(app)) {
      return fastify[options.name].services.link.proxy.logFiles(app);
    }
    const pageData = (await listLogFiles(logsDirOf(app))).map(item => Object.assign({}, item, { mtime: toIsoInTz(item.mtime, options.logTimezone) }));
    return { pageData, totalCount: pageData.length };
  };

  const resolveAppLogFile = async ({ name, file }) => {
    const app = await getByName(name);
    const filePath = await resolveExistingLogFile(app, file);
    const { size } = await fs.stat(filePath);
    return { path: filePath, fileName: file, size, compressed: file.endsWith('.gz') };
  };

  const resolveAppLogFiles = async ({ name, files = [] }) => {
    const app = await getByName(name);
    const items = [];
    for (const fileName of Array.from(new Set(files))) {
      const filePath = await resolveExistingLogFile(app, fileName);
      const { size, mtime } = await fs.stat(filePath);
      items.push({ path: filePath, fileName, size, mtime, compressed: fileName.endsWith('.gz') });
    }
    return { name: app.name, files: items };
  };

  const removeLogFiles = async ({ name, files = [] }) => {
    const app = await getByName(name);
    assertNotLinked(app, '删除远程日志');
    const targets = [];
    for (const fileName of files) {
      if (isCurrentFileName(fileName)) {
        httpError(400, `cannot remove current log file ${fileName}`);
      }
      try {
        targets.push({ fileName, filePath: resolveLogFile(logsDirOf(app), fileName) });
      } catch (e) {
        httpError(400, e.message);
      }
    }
    const removed = [];
    for (const { fileName, filePath } of targets) {
      if (await fs.pathExists(filePath)) {
        await fs.remove(filePath);
        removed.push(fileName);
      }
    }
    return { removed };
  };

  const getLoadStore = () => fastify[options.name].loadStore;

  const load = async ({ name }) => {
    const app = await getByName(name);
    const store = getLoadStore();
    return {
      intervalMs: options.loadSampleIntervalMs > 0 ? options.loadSampleIntervalMs : 0,
      current: store ? store.latest(app.name) : null,
      pageData: store ? store.history(app.name) : []
    };
  };

  const emitAppLog = async (appName, stream, content) => {
    const hub = getLogHub();
    if (!hub) {
      return;
    }
    const app = await models.app.findOne({ where: { name: appName } });
    if (!app) {
      return;
    }
    hub.emit(`log:${appName}`, {
      appName,
      stream,
      content: convertLogText(content, options.logTimezone),
      line: await countLines(currentLogFile(app, stream)),
      loggedAt: toIsoInTz(new Date(), options.logTimezone)
    });
  };

  const readAppLogLines = async (name, stream, n) => {
    const app = await getByName(name);
    return readLastLines(currentLogFile(app, stream), n, { timezone: options.logTimezone });
  };

  const appendAppLog = async (appName, stream, content) => {
    const app = await models.app.findOne({ where: { name: appName } });
    if (!app) {
      return;
    }
    await appendLog(currentLogFile(app, stream), content);
    await emitAppLog(appName, stream, content);
  };

  Object.assign(ctx, {
    currentLogFile,
    logs,
    logFiles,
    resolveAppLogFile,
    resolveAppLogFiles,
    removeLogFiles,
    load,
    getLoadStore,
    emitAppLog,
    readLastLines: readAppLogLines,
    appendAppLog
  });
};

module.exports = registerLogs;
