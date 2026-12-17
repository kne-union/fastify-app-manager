const { expect } = require('chai');
const os = require('node:os');
const path = require('node:path');
const fs = require('fs-extra');
const Fastify = require('fastify');
const SequelizeLib = require('sequelize');
const { QueryTypes } = require('sequelize');
const { createSequelizeFromEnv } = require('../libs/utils/migrate');
const { createMockPm2, installMockPm2, uninstallMockPm2 } = require('./helpers/mockPm2');
const { clampPositiveInt, wrapLimitedSelect, selectWithTimeout, isQueryTimeoutError } = require('../libs/utils/limitedQuery');

describe('limited query', () => {
  it('caps page size and wraps SELECT with LIMIT', () => {
    expect(clampPositiveInt(100000, 20, 500)).to.equal(500);
    expect(clampPositiveInt('nope', 20, 500)).to.equal(20);
    expect(clampPositiveInt(0, 20, 500)).to.equal(1);
    expect(wrapLimitedSelect('SELECT id FROM t ORDER BY id', 3)).to.equal('SELECT * FROM (SELECT id FROM t ORDER BY id) AS app_manager_q LIMIT 3');
    expect(wrapLimitedSelect('EXPLAIN SELECT 1', 3)).to.equal('EXPLAIN SELECT 1');
  });

  it('applies LIMIT inside sqlite', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fam-limit-'));
    const sequelize = createSequelizeFromEnv({ DB_DIALECT: 'sqlite', DB_STORAGE: path.join(dir, 't.sqlite') });
    try {
      await sequelize.query('CREATE TABLE t (id INTEGER)');
      for (let id = 1; id <= 5; id += 1) {
        await sequelize.query('INSERT INTO t (id) VALUES (?)', { replacements: [id] });
      }
      const sql = wrapLimitedSelect('SELECT id FROM t ORDER BY id', 3);
      const rows = await selectWithTimeout(sequelize, sql, { timeoutMs: 15000, type: QueryTypes.SELECT });
      expect(rows.map(row => row.id)).to.deep.equal([1, 2, 3]);
    } finally {
      await sequelize.close();
      await fs.remove(dir);
    }
  });

  it('sets postgres statement_timeout on the same transaction', async () => {
    const calls = [];
    const tx = { id: 'tx' };
    const sequelize = {
      getDialect: () => 'postgres',
      transaction: async fn => fn(tx),
      query: async (sql, queryOptions) => {
        calls.push({ sql, transaction: queryOptions.transaction, type: queryOptions.type });
        return [{ n: 1 }];
      }
    };
    const rows = await selectWithTimeout(sequelize, 'SELECT 1 AS n', { timeoutMs: 15000, type: QueryTypes.SELECT });
    expect(rows).to.deep.equal([{ n: 1 }]);
    expect(calls.map(call => call.sql)).to.deep.equal(['SET LOCAL statement_timeout = 15000', 'SELECT 1 AS n']);
    expect(calls.every(call => call.transaction === tx)).to.equal(true);
    expect(calls[1].type).to.equal(QueryTypes.SELECT);
  });

  it('sets and clears mysql MAX_EXECUTION_TIME on the same transaction', async () => {
    const calls = [];
    const tx = { id: 'tx' };
    const sequelize = {
      getDialect: () => 'mysql',
      transaction: async fn => fn(tx),
      query: async (sql, queryOptions) => {
        calls.push({ sql, transaction: queryOptions.transaction });
        return [];
      }
    };
    await selectWithTimeout(sequelize, 'SELECT 1', { timeoutMs: 15000, type: QueryTypes.SELECT });
    expect(calls.map(call => call.sql)).to.deep.equal(['SET SESSION MAX_EXECUTION_TIME = 15000', 'SELECT 1', 'SET SESSION MAX_EXECUTION_TIME = 0']);
    expect(calls.every(call => call.transaction === tx)).to.equal(true);
  });

  it('sets and clears mariadb max_statement_time on the same transaction', async () => {
    const calls = [];
    const tx = { id: 'tx' };
    const sequelize = {
      getDialect: () => 'mariadb',
      transaction: async fn => fn(tx),
      query: async (sql, queryOptions) => {
        calls.push({ sql, transaction: queryOptions.transaction });
        return [];
      }
    };
    await selectWithTimeout(sequelize, 'SELECT 1', { timeoutMs: 15000, type: QueryTypes.SELECT });
    expect(calls.map(call => call.sql)).to.deep.equal(['SET SESSION max_statement_time = 15', 'SELECT 1', 'SET SESSION max_statement_time = 0']);
    expect(calls.every(call => call.transaction === tx)).to.equal(true);
  });

  it('stops waiting when a sqlite query exceeds the timeout', async () => {
    const sequelize = {
      getDialect: () => 'sqlite',
      query: () => new Promise(resolve => setTimeout(() => resolve([{ id: 1 }]), 80))
    };
    try {
      await selectWithTimeout(sequelize, 'SELECT 1', { timeoutMs: 20 });
      throw new Error('should have timed out');
    } catch (err) {
      expect(isQueryTimeoutError(err)).to.equal(true);
      expect(err.statusCode).to.equal(408);
    }
  });
});

describe('query timeout on the data API', function () {
  this.timeout(20000);

  let appsRoot;
  let fastify;

  beforeEach(async () => {
    appsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'fam-query-timeout-'));
    installMockPm2(createMockPm2());
    fastify = Fastify({ logger: false });
    await fastify.register(require('@fastify/sensible'));
    await fastify.register(require('@kne/fastify-sequelize'), {
      db: { dialect: 'sqlite', storage: path.join(appsRoot, 'host.sqlite'), logging: false }
    });
    await fastify.register(require('..'), {
      appsRoot,
      hostName: 'test-host',
      portMin: 5200,
      portMax: 5299,
      healthCheckTimeoutMs: 200,
      healthCheckIntervalMs: 50,
      sseHeartbeatMs: 50,
      createAuthenticate: () => [],
      migrateBeforeStart: false,
      dbQueryTimeoutMs: 40
    });
    await fastify.sequelize.sync();
    await fastify.ready();
  });

  afterEach(async () => {
    if (fastify) {
      await fastify.close();
    }
    uninstallMockPm2();
    await fs.remove(appsRoot);
  });

  it('returns 408 when the shared-db select exceeds dbQueryTimeoutMs', async () => {
    await fastify.inject({
      method: 'POST',
      url: '/api/v1/app-manager/app/create',
      payload: { name: 'slowapp', label: 'Slow' }
    });
    const detail = await fastify.inject({ method: 'GET', url: '/api/v1/app-manager/app/detail?name=slowapp' });
    const sequelize = createSequelizeFromEnv(fastify.appManager.services.dbops.resolveEnvForApp(detail.json()));
    await sequelize.query('CREATE TABLE t_slow (id INTEGER)');
    await sequelize.query('INSERT INTO t_slow (id) VALUES (1)');
    await sequelize.close();
    await fastify.inject({
      method: 'POST',
      url: '/api/v1/app-manager/app/db/tables/register',
      payload: { name: 'slowapp', tables: ['t_slow'] }
    });

    const Sequelize = SequelizeLib.Sequelize || SequelizeLib;
    const originalQuery = Sequelize.prototype.query;
    Sequelize.prototype.query = function (sql, queryOptions) {
      if (String(sql).includes('app_manager_q')) {
        return new Promise(resolve => setTimeout(() => resolve([[], {}]), 200));
      }
      return originalQuery.call(this, sql, queryOptions);
    };
    try {
      const timedOut = await fastify.inject({
        method: 'POST',
        url: '/api/v1/app-manager/app/db/query',
        payload: { name: 'slowapp', sql: 'SELECT id FROM t_slow' }
      });
      expect(timedOut.statusCode).to.equal(408);
      expect(timedOut.body).to.match(/exceeded 40ms/);
    } finally {
      Sequelize.prototype.query = originalQuery;
    }
  });
});
