const fp = require('fastify-plugin');
const createAppContext = require('../app-service/context');
const registerPresent = require('../app-service/present');
const registerLogs = require('../app-service/logs');
const registerVersions = require('../app-service/versions');
const registerEnv = require('../app-service/env');
const registerStatus = require('../app-service/status');
const registerLifecycle = require('../app-service/lifecycle');
const registerRecords = require('../app-service/records');

// 实现放在 libs/app-service。不能放在 libs/services 的子目录里：
// @fastify/autoload 会把目录名追加到 options.prefix，/api/v1/app-manager 会变成 /api/v1/app-manager/app。
module.exports = fp(
  async (fastify, options) => {
    const ctx = createAppContext(fastify, options);
    registerPresent(ctx);
    registerLogs(ctx);
    registerVersions(ctx);
    registerEnv(ctx);
    registerStatus(ctx);
    registerLifecycle(ctx);
    registerRecords(ctx);

    Object.assign(fastify[options.name].services, {
      app: {
        create: ctx.create,
        save: ctx.save,
        saveEnv: ctx.saveEnv,
        list: ctx.list,
        centerList: ctx.centerList,
        pwaManifest: ctx.pwaManifest,
        resolvePwaEntry: ctx.resolvePwaEntry,
        detail: ctx.detail,
        uploadVersion: ctx.uploadVersion,
        listVersions: ctx.listVersions,
        deploy: ctx.deploy,
        start: ctx.start,
        stop: ctx.stop,
        restart: ctx.restart,
        syncStatus: ctx.syncStatus,
        syncAllStatuses: ctx.syncAllStatuses,
        remove: ctx.remove,
        resolveVersionPackage: ctx.resolveVersionPackage,
        listMissingArtifacts: ctx.listMissingArtifacts,
        restoreArtifact: ctx.restoreArtifact,
        restoreMissingArtifacts: ctx.restoreMissingArtifacts,
        pruneVersionArtifacts: ctx.pruneVersionArtifacts,
        pruneAllVersionArtifacts: ctx.pruneAllVersionArtifacts,
        getMigrationFiles: ctx.getMigrationFiles,
        saveMigrationFiles: ctx.saveMigrationFiles,
        logs: ctx.logs,
        logFiles: ctx.logFiles,
        resolveAppLogFile: ctx.resolveAppLogFile,
        resolveAppLogFiles: ctx.resolveAppLogFiles,
        removeLogFiles: ctx.removeLogFiles,
        load: ctx.load,
        getLoadStore: ctx.getLoadStore,
        getDeployProgress: ctx.getDeployProgress,
        waitDeployProgress: ctx.waitDeployProgress,
        deployList: ctx.deployList,
        deployDetail: ctx.deployDetail,
        lastDeployment: ctx.lastDeployment,
        markInterruptedDeploys: ctx.markInterruptedDeploys,
        settleDeployReady: ctx.settleDeployReady,
        getEnvDeclaration: ctx.getEnvDeclaration,
        listInjectedEnvKeys: ctx.listInjectedEnvKeys,
        toPublicApp: ctx.toPublicApp,
        mountPrefix: ctx.mountPrefix,
        findByHost: ctx.findByHost,
        findByPathName: ctx.findByPathName,
        readLastLines: ctx.readLastLines,
        getLogHub: ctx.getLogHub,
        emitAppLog: ctx.emitAppLog,
        appendAppLog: ctx.appendAppLog
      }
    });
  },
  { name: 'app-manager-app-service' }
);
