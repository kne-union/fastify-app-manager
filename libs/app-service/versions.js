const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('fs-extra');
const { prepareVersionArtifact } = require('../utils/version');
const { readEnvSchema } = require('../utils/envSchema');
const { readSqlDir, writeSqlDir } = require('../utils/versionSql');
const { assertNotLinked, isLinked } = require('../utils/appKind');

const registerVersions = ctx => {
  const { fastify, options, models, httpError, getByName } = ctx;

  const versionSqlDir = ver => path.join(ver.artifactPath, 'server', ver.migrationPath || options.sqlPath || 'sql');

  const hasArtifact = ver => fs.pathExists(path.join(ver.artifactPath, 'server'));

  /** SQL 以数据库为准；旧版本行（migrationFiles 为空）首次访问时从版本目录回填 */
  const getMigrationFiles = async ver => {
    if (Array.isArray(ver.migrationFiles)) {
      return ver.migrationFiles;
    }
    if (!(await hasArtifact(ver))) {
      return [];
    }
    const files = await readSqlDir(versionSqlDir(ver));
    await ver.update({ migrationFiles: files, hasMigration: files.length > 0 });
    return files;
  };

  /** 写库，版本目录在磁盘上时同步覆盖其 .sql */
  const saveMigrationFiles = async (ver, files) => {
    const sorted = [...files].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    await ver.update({ migrationFiles: sorted, hasMigration: sorted.length > 0 });
    if (await hasArtifact(ver)) {
      await writeSqlDir(versionSqlDir(ver), sorted);
    }
    return sorted;
  };

  const toPublicVersion = (row, files = row.migrationFiles) => {
    const { migrationFiles, envSchema, ...json } = row.toJSON();
    if (Array.isArray(files) && files.length) {
      json.sqlFiles = files.map(item => item.name);
    }
    json.hasEnvSchema = !!envSchema;
    return json;
  };

  /** schema 以数据库为准；旧版本行（envSchema 为空）且版本目录在磁盘时从目录回填 */
  const getVersionEnvSchema = async ver => {
    if (ver.envSchema) {
      return ver.envSchema;
    }
    if (!(await hasArtifact(ver))) {
      return null;
    }
    try {
      const schema = await readEnvSchema(path.join(ver.artifactPath, 'server'));
      await ver.update({ envSchema: schema });
      return schema;
    } catch (e) {
      return null;
    }
  };

  const uploadVersion = async ({ name, version, label, zipBuffer, fileId }) => {
    if (!version) {
      httpError(400, 'version is required');
    }
    let app = await models.app.findOne({ where: { name } });
    if (!app) {
      httpError(404, `app ${name} not found; create it first`);
    }
    assertNotLinked(app, '版本上传');
    // The (app_name, version) unique index also covers soft-deleted rows, so they must be purged before reuse.
    const dup = await models.appVersion.findOne({ where: { appName: name, version }, paranoid: false });
    if (dup && !dup.isSoftDeleted()) {
      httpError(409, `version ${version} already exists`);
    }
    if (dup) {
      await dup.destroy({ force: true });
    }

    // Prepare outside the version table so failed or in-progress uploads never appear in the version list.
    const versionsDir = path.join(app.rootPath, 'versions');
    const stagingPath = path.join(versionsDir, `.staging-${crypto.randomUUID()}`);
    // 有宿主文件的版本只校验不常驻磁盘，部署时再解压；没有的只能保留目录
    const keepArtifact = !fileId;
    let prepared;
    let migrationFiles;
    try {
      prepared = await prepareVersionArtifact({
        zipBuffer,
        artifactPath: stagingPath,
        maxZipSize: options.maxZipSize,
        maxZipEntries: options.maxZipEntries,
        npmInstallTimeoutMs: options.npmInstallTimeoutMs,
        sqlPath: options.sqlPath,
        install: keepArtifact
      });
      migrationFiles = await readSqlDir(path.join(stagingPath, 'server', prepared.migrationPath));
    } catch (e) {
      await fs.remove(stagingPath).catch(() => {});
      httpError(400, e.message);
    }

    let artifactPath = null;
    try {
      const result = await models.appVersion.sequelize.transaction(async transaction => {
        const versionRow = await models.appVersion.create(
          {
            appName: name,
            version,
            label: label || null,
            artifactPath: stagingPath,
            hasMigration: migrationFiles.length > 0,
            migrationPath: prepared.migrationPath,
            fileId: fileId ? String(fileId) : null,
            migrationFiles,
            envSchema: prepared.envSchema
          },
          { transaction }
        );
        artifactPath = path.join(versionsDir, String(versionRow.id));
        if (keepArtifact) {
          await fs.move(stagingPath, artifactPath);
        }
        await versionRow.update({ artifactPath }, { transaction });
        return toPublicVersion(versionRow);
      });
      if (!keepArtifact) {
        await fs.remove(stagingPath).catch(() => {});
      }
      return result;
    } catch (e) {
      await fs.remove(stagingPath).catch(() => {});
      if (artifactPath && keepArtifact) {
        await fs.remove(artifactPath).catch(() => {});
      }
      if (e.name === 'SequelizeUniqueConstraintError') {
        httpError(409, `version ${version} already exists`);
      }
      throw e;
    }
  };

  const listVersions = async ({ name, perPage = 20, currentPage = 1 }) => {
    await getByName(name);
    const { rows, count } = await models.appVersion.findAndCountAll({
      where: { appName: name },
      offset: perPage * (currentPage - 1),
      limit: perPage,
      order: [['createdAt', 'DESC']]
    });
    const pageData = await Promise.all(
      rows.map(async row => {
        const files = await getMigrationFiles(row);
        return toPublicVersion(row, files);
      })
    );
    return { pageData, totalCount: count };
  };

  const listArtifactFiles = async (root, dir = '') => {
    const files = [];
    for (const entry of await fs.readdir(path.join(root, dir), { withFileTypes: true })) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      // 部署时装的依赖与复制进 server 的 build 都不属于原始包
      if (rel === 'server/node_modules' || rel === 'server/build') {
        continue;
      }
      if (entry.isDirectory()) {
        files.push(...(await listArtifactFiles(root, rel)));
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
    return files;
  };

  /** 有 fileId 时返回原始 zip；否则从版本目录还原包内容（不含 server/node_modules、server/build） */
  const resolveVersionPackage = async ({ name, versionId }) => {
    await getByName(name);
    const ver = await models.appVersion.findByPk(versionId);
    if (!ver || ver.appName !== name) {
      httpError(404, 'version not found');
    }
    const fileName = `${name}-${ver.version}.zip`;
    if (ver.fileId && typeof options.resolveVersionFile === 'function') {
      try {
        const buffer = await options.resolveVersionFile({ fileId: ver.fileId, name, version: ver.version });
        return { fileName, buffer };
      } catch (e) {
        fastify.log.warn({ err: e, app: name, version: ver.version }, 'resolve version file failed, fallback to artifact');
      }
    }
    if (!(await fs.pathExists(path.join(ver.artifactPath, 'server')))) {
      httpError(404, 'version package not found');
    }
    return { fileName, artifactPath: ver.artifactPath, files: await listArtifactFiles(ver.artifactPath) };
  };

  const linkCurrent = async (app, artifactPath) => {
    const currentLink = path.join(app.rootPath, 'current');
    await fs.remove(currentLink).catch(() => {});
    await fs.symlink(artifactPath, currentLink).catch(async () => {
      // Windows fallback: copy marker file
      await fs.writeFile(path.join(app.rootPath, 'current-path.txt'), artifactPath);
    });
  };

  /** 只做 fs 检查：返回当前版本目录（artifactPath/server）缺失的应用 */
  const listMissingArtifacts = async () => {
    const { Op } = fastify.sequelize.Sequelize;
    // 恢复按创建顺序排队：不指定 order 时顺序取决于库的查询计划/索引，改索引后会变
    const apps = await models.app.findAll({
      where: { currentVersionId: { [Op.ne]: null } },
      order: [
        ['createdAt', 'ASC'],
        ['id', 'ASC']
      ]
    });
    const missing = [];
    for (const app of apps) {
      if (isLinked(app)) {
        continue;
      }
      const ver = await models.appVersion.findByPk(app.currentVersionId);
      if (ver && !(await fs.pathExists(path.join(ver.artifactPath, 'server')))) {
        missing.push({ app, ver });
      }
    }
    return missing;
  };

  const canResolveFile = ver => !!ver.fileId && typeof options.resolveVersionFile === 'function';

  /** 版本目录不在磁盘时按 fileId 取回 zip 解压并装依赖；再以数据库中的 SQL 覆盖目录内 .sql */
  const materializeArtifact = async (app, ver, { onProgress, onLog } = {}) => {
    if (await hasArtifact(ver)) {
      onProgress && onProgress('reuse');
    } else {
      if (!canResolveFile(ver)) {
        throw new Error(`version ${ver.version} artifact missing and cannot be restored without fileId`);
      }
      const stagingPath = path.join(app.rootPath, 'versions', `.staging-${crypto.randomUUID()}`);
      try {
        onProgress && onProgress('download');
        const zipBuffer = await options.resolveVersionFile({ fileId: ver.fileId, name: app.name, version: ver.version });
        await prepareVersionArtifact({
          zipBuffer,
          artifactPath: stagingPath,
          maxZipSize: options.maxZipSize,
          maxZipEntries: options.maxZipEntries,
          npmInstallTimeoutMs: options.npmInstallTimeoutMs,
          sqlPath: options.sqlPath,
          // 老版本可能没有 env.schema.json：照常还原目录，由启动前的环境变量校验给出提示
          requireEnvSchema: false,
          onProgress,
          onLog
        });
        await fs.move(stagingPath, ver.artifactPath, { overwrite: true });
      } catch (e) {
        await fs.remove(stagingPath).catch(() => {});
        throw e;
      }
    }
    await writeSqlDir(versionSqlDir(ver), await getMigrationFiles(ver));
  };

  /** 删除非当前版本中可从宿主文件重建的目录；删前先把 SQL 回填进库 */
  const pruneVersionArtifacts = async app => {
    const versions = await models.appVersion.findAll({ where: { appName: app.name } });
    const removed = [];
    for (const ver of versions) {
      if (String(ver.id) === String(app.currentVersionId) || !canResolveFile(ver) || !(await fs.pathExists(ver.artifactPath))) {
        continue;
      }
      await getMigrationFiles(ver);
      await fs.remove(ver.artifactPath);
      removed.push(ver.version);
    }
    if (removed.length) {
      fastify.log.info({ app: app.name, versions: removed }, 'pruned non-current version artifacts');
    }
    return removed;
  };

  const pruneAllVersionArtifacts = async () => {
    const results = [];
    for (const app of await models.app.findAll()) {
      try {
        results.push({ name: app.name, removed: await pruneVersionArtifacts(app) });
      } catch (e) {
        fastify.log.warn({ err: e, app: app.name }, 'prune version artifacts failed');
      }
    }
    return results;
  };

  /** 补回当前版本目录并恢复 current 链接；不跑 SQL 迁移。progress 存在时记录到部署记录 */
  const restoreArtifact = async ({ app, ver, progress }) => {
    if (!canResolveFile(ver)) {
      fastify.log.warn({ app: app.name, version: ver.version }, 'current version artifact missing and cannot be restored without fileId');
      progress && progress.report('package', 'error', { message: 'current version artifact missing and cannot be restored without fileId' });
      return { name: app.name, version: ver.version, action: 'skipped', reason: 'no fileId' };
    }
    try {
      progress && progress.report('package', 'running');
      await materializeArtifact(app, ver, {
        onProgress: progress ? detail => progress.report('package', 'running', { detail }) : undefined,
        onLog: progress ? progress.log : undefined
      });
      await linkCurrent(app, ver.artifactPath);
      progress && progress.report('package', 'done');
      fastify.log.info({ app: app.name, version: ver.version }, 'current version artifact restored from file');
      return Object.assign({ name: app.name, version: ver.version, action: 'restored' }, progress ? { progressId: progress.progressId } : {});
    } catch (e) {
      fastify.log.warn({ err: e, app: app.name, version: ver.version }, 'restore current version artifact failed');
      progress && progress.report('package', 'error', { message: e.message });
      return Object.assign({ name: app.name, version: ver.version, action: 'failed', reason: e.message }, progress ? { progressId: progress.progressId } : {});
    }
  };

  const restoreMissingArtifacts = async () => {
    const results = [];
    for (const item of await listMissingArtifacts()) {
      results.push(await restoreArtifact(item));
    }
    return results;
  };

  Object.assign(ctx, {
    getVersionEnvSchema,
    materializeArtifact,
    linkCurrent,
    pruneVersionArtifacts,
    uploadVersion,
    listVersions,
    resolveVersionPackage,
    listMissingArtifacts,
    restoreArtifact,
    restoreMissingArtifacts,
    pruneAllVersionArtifacts,
    getMigrationFiles,
    saveMigrationFiles
  });
};

module.exports = registerVersions;
