const ROW_QUERY = /^(SELECT|WITH)\b/i;

const clampPositiveInt = (value, fallback, max) => {
  const n = Number(value);
  const base = Number.isFinite(n) ? Math.floor(n) : fallback;
  const hi = Number(max);
  const cap = Number.isFinite(hi) && hi > 0 ? Math.floor(hi) : base;
  return Math.min(cap, Math.max(1, base));
};

const wrapLimitedSelect = (sql, limit) => {
  const n = Math.floor(Number(limit));
  if (!ROW_QUERY.test(String(sql || '')) || !Number.isSafeInteger(n) || n <= 0) {
    return sql;
  }
  return `SELECT * FROM (${sql}) AS app_manager_q LIMIT ${n}`;
};

const timeoutMsOf = timeoutMs => {
  const n = Number(timeoutMs);
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  const ms = Math.floor(n);
  return Number.isSafeInteger(ms) ? ms : 0;
};

const isQueryTimeoutError = err => {
  if (!err) {
    return false;
  }
  if (err.statusCode === 408) {
    return true;
  }
  const code = err.code || err.original?.code || err.parent?.code;
  if (code === '57014' || code === 'ER_QUERY_TIMEOUT') {
    return true;
  }
  const errno = err.errno || err.original?.errno || err.parent?.errno;
  if (errno === 3024) {
    return true;
  }
  return /statement timeout|max_execution_time exceeded|max_statement_time exceeded|Query read timeout|query exceeded \d+ms/i.test(String(err.message || ''));
};

const selectWithTimeout = async (sequelize, sql, { replacements, timeoutMs, type } = {}) => {
  const queryOptions = { replacements: replacements || {} };
  if (type) {
    queryOptions.type = type;
  }
  const ms = timeoutMsOf(timeoutMs);
  if (!ms) {
    return sequelize.query(sql, queryOptions);
  }
  const dialect = String(sequelize.getDialect?.() || '');
  if (dialect === 'postgres') {
    return sequelize.transaction(async transaction => {
      await sequelize.query(`SET LOCAL statement_timeout = ${ms}`, { transaction });
      return sequelize.query(sql, { ...queryOptions, transaction });
    });
  }
  if (dialect === 'mysql') {
    return sequelize.transaction(async transaction => {
      await sequelize.query(`SET SESSION MAX_EXECUTION_TIME = ${ms}`, { transaction });
      try {
        return await sequelize.query(sql, { ...queryOptions, transaction });
      } finally {
        await sequelize.query('SET SESSION MAX_EXECUTION_TIME = 0', { transaction }).catch(() => {});
      }
    });
  }
  if (dialect === 'mariadb') {
    const seconds = ms / 1000;
    return sequelize.transaction(async transaction => {
      await sequelize.query(`SET SESSION max_statement_time = ${seconds}`, { transaction });
      try {
        return await sequelize.query(sql, { ...queryOptions, transaction });
      } finally {
        await sequelize.query('SET SESSION max_statement_time = 0', { transaction }).catch(() => {});
      }
    });
  }
  // sqlite 的 sequelize 事务会另开连接，驱动也没有语句级取消。超时后停止等待，查询仍可能在默认连接上跑完。
  let timer;
  const pending = sequelize.query(sql, queryOptions);
  pending.catch(() => {});
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`query exceeded ${ms}ms`);
          err.statusCode = 408;
          reject(err);
        }, ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

module.exports = {
  clampPositiveInt,
  wrapLimitedSelect,
  selectWithTimeout,
  isQueryTimeoutError
};
