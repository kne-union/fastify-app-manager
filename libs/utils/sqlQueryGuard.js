const WRITE_OR_DDL = /\b(INSERT|UPDATE|DELETE|REPLACE|MERGE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|ATTACH|DETACH|VACUUM|REINDEX|INTO)\b/i;

const ALLOWED_START = /^(WITH|SELECT|EXPLAIN|SHOW|DESCRIBE|DESC|PRAGMA)\b/i;

const QUERY_BOUNDARY = new Set(['union', 'except', 'intersect']);
const LIST_BREAK = new Set(['where', 'group', 'order', 'limit', 'offset', 'fetch', 'having', 'window', 'union', 'except', 'intersect', 'for']);
const JOIN_INTRO = new Set(['join', 'inner', 'left', 'right', 'full', 'cross', 'natural', 'outer']);
const ALIAS_BLOCK = new Set([...LIST_BREAK, ...JOIN_INTRO, 'on', 'using', 'as', 'set', 'select', 'from', 'table', 'where']);

const stripSqlComments = sql =>
  String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const blankStrings = sql => {
  let out = '';
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "'") {
      out += ' ';
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += '  ';
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          out += ' ';
          break;
        }
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (sql[i] === '$') {
      const match = /^\$[A-Za-z0-9_]*\$/.exec(sql.slice(i));
      if (match) {
        const closeAt = sql.indexOf(match[0], i + match[0].length);
        const end = closeAt === -1 ? sql.length : closeAt + match[0].length;
        out += ' '.repeat(end - i);
        i = end - 1;
        continue;
      }
    }
    out += sql[i];
  }
  return out;
};

const tokenize = sql => {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '"' || c === '`' || c === '[') {
      const end = c === '[' ? ']' : c;
      i += 1;
      let value = '';
      while (i < sql.length && sql[i] !== end) {
        if ((c === '"' || c === '`') && sql[i] === end && sql[i + 1] === end) {
          value += end;
          i += 2;
          continue;
        }
        value += sql[i];
        i += 1;
      }
      if (sql[i] === end) {
        i += 1;
      }
      tokens.push({ type: 'ident', value });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[\w$]/.test(sql[j])) {
        j += 1;
      }
      tokens.push({ type: 'word', value: sql.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ type: 'sym', value: c });
    i += 1;
  }
  return tokens;
};

const wordIs = (token, word) => Boolean(token && token.type === 'word' && token.value.toLowerCase() === word);

const matchParen = (tokens, openIdx) => {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    if (tokens[i].type === 'sym' && tokens[i].value === '(') {
      depth += 1;
    } else if (tokens[i].type === 'sym' && tokens[i].value === ')') {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
};

const readQualified = (tokens, i) => {
  const token = tokens[i];
  if (!token || (token.type !== 'word' && token.type !== 'ident')) {
    return null;
  }
  if (token.type === 'word' && ALIAS_BLOCK.has(token.value.toLowerCase())) {
    return null;
  }
  let table = token.value;
  let j = i + 1;
  while (tokens[j]?.type === 'sym' && tokens[j].value === '.' && (tokens[j + 1]?.type === 'word' || tokens[j + 1]?.type === 'ident')) {
    table = tokens[j + 1].value;
    j += 2;
  }
  return { table, next: j };
};

const skipAlias = (tokens, i, end) => {
  if (wordIs(tokens[i], 'as')) {
    i += 1;
  }
  const token = tokens[i];
  if (i < end && token && (token.type === 'ident' || (token.type === 'word' && !ALIAS_BLOCK.has(token.value.toLowerCase())))) {
    i += 1;
  }
  return i;
};

const scanLoose = (tokens, i, end, scope, state) => {
  while (i < end) {
    if (tokens[i]?.type === 'sym' && tokens[i].value === '(') {
      const close = matchParen(tokens, i);
      if (close < 0 || close > end) {
        state.unresolved = true;
        return;
      }
      scanLoose(tokens, i + 1, close, scope, state);
      i = close + 1;
      continue;
    }
    if (wordIs(tokens[i], 'select') || wordIs(tokens[i], 'with') || wordIs(tokens[i], 'table')) {
      const next = readQuery(tokens, i, end, scope, state);
      i = next > i ? next : i + 1;
      continue;
    }
    i += 1;
  }
};

const readOneTable = (tokens, i, end, scope, state) => {
  while (wordIs(tokens[i], 'only') || wordIs(tokens[i], 'lateral')) {
    i += 1;
  }
  if (tokens[i]?.type === 'sym' && tokens[i].value === '(') {
    const close = matchParen(tokens, i);
    if (close < 0 || close > end) {
      state.unresolved = true;
      return end;
    }
    readQuery(tokens, i + 1, close, scope, state);
    return skipAlias(tokens, close + 1, end);
  }
  const qualified = readQualified(tokens, i);
  if (!qualified) {
    state.unresolved = true;
    return i + 1;
  }
  if (tokens[qualified.next]?.type === 'sym' && tokens[qualified.next].value === '(') {
    state.unresolved = true;
    const close = matchParen(tokens, qualified.next);
    if (close < 0) {
      return end;
    }
    scanLoose(tokens, qualified.next + 1, close, scope, state);
    return skipAlias(tokens, close + 1, end);
  }
  if (!scope.has(qualified.table)) {
    state.tables.add(qualified.table);
  }
  return skipAlias(tokens, qualified.next, end);
};

const skipJoinTail = (tokens, i, end, scope, state) => {
  if (wordIs(tokens[i], 'using')) {
    i += 1;
    if (tokens[i]?.value === '(') {
      const close = matchParen(tokens, i);
      return close < 0 ? end : close + 1;
    }
    return i;
  }
  if (!wordIs(tokens[i], 'on')) {
    return i;
  }
  i += 1;
  let depth = 0;
  while (i < end) {
    const token = tokens[i];
    if (token.type === 'sym' && token.value === '(') {
      const close = matchParen(tokens, i);
      if (close < 0 || close > end) {
        state.unresolved = true;
        return end;
      }
      scanLoose(tokens, i + 1, close, scope, state);
      i = close + 1;
      continue;
    }
    if (token.type === 'sym' && token.value === ')') {
      if (depth === 0) {
        return i;
      }
      depth -= 1;
    }
    if (depth === 0 && token.type === 'sym' && token.value === ',') {
      return i;
    }
    if (depth === 0 && token.type === 'word' && (JOIN_INTRO.has(token.value.toLowerCase()) || LIST_BREAK.has(token.value.toLowerCase()))) {
      return i;
    }
    i += 1;
  }
  return i;
};

const readTableList = (tokens, i, end, scope, state) => {
  while (i < end) {
    const before = i;
    i = readOneTable(tokens, i, end, scope, state);
    if (i === before) {
      state.unresolved = true;
      i += 1;
    }
    if (tokens[i]?.type === 'sym' && tokens[i].value === ',') {
      i += 1;
      continue;
    }
    break;
  }
  return i;
};

const readFromClause = (tokens, i, end, scope, state) => {
  i = readTableList(tokens, i, end, scope, state);
  while (i < end) {
    const mark = i;
    while (i < end && tokens[i].type === 'word' && JOIN_INTRO.has(tokens[i].value.toLowerCase()) && !wordIs(tokens[i], 'join')) {
      i += 1;
    }
    if (!wordIs(tokens[i], 'join')) {
      return mark;
    }
    i += 1;
    i = readOneTable(tokens, i, end, scope, state);
    i = skipJoinTail(tokens, i, end, scope, state);
  }
  return i;
};

const readSelect = (tokens, i, end, scope, state) => {
  i += 1;
  while (i < end) {
    const token = tokens[i];
    if (token.type === 'sym' && token.value === '(') {
      const close = matchParen(tokens, i);
      if (close < 0 || close > end) {
        state.unresolved = true;
        return end;
      }
      const inner = tokens[i + 1];
      if (wordIs(inner, 'select') || wordIs(inner, 'with') || wordIs(inner, 'table')) {
        readQuery(tokens, i + 1, close, scope, state);
      } else {
        scanLoose(tokens, i + 1, close, scope, state);
      }
      i = close + 1;
      continue;
    }
    if (token.type === 'sym' && token.value === ')') {
      return i;
    }
    if (token.type === 'word' && QUERY_BOUNDARY.has(token.value.toLowerCase())) {
      return i;
    }
    if (wordIs(token, 'from')) {
      i = readFromClause(tokens, i + 1, end, scope, state);
      continue;
    }
    i += 1;
  }
  return i;
};

const readTableKeyword = (tokens, i, end, scope, state) => {
  const qualified = readQualified(tokens, i + 1);
  if (!qualified) {
    state.unresolved = true;
    return i + 1;
  }
  if (!scope.has(qualified.table)) {
    state.tables.add(qualified.table);
  }
  return skipAlias(tokens, qualified.next, end);
};

const readWith = (tokens, i, end, scope, state, recursive) => {
  const local = new Set(scope);
  while (i < end) {
    const nameToken = tokens[i];
    if (!nameToken || (nameToken.type !== 'word' && nameToken.type !== 'ident')) {
      state.unresolved = true;
      return end;
    }
    const cteName = nameToken.value;
    i += 1;
    if (tokens[i]?.type === 'sym' && tokens[i].value === '(') {
      const close = matchParen(tokens, i);
      if (close < 0) {
        state.unresolved = true;
        return end;
      }
      if (wordIs(tokens[close + 1], 'as')) {
        i = close + 1;
      }
    }
    if (!wordIs(tokens[i], 'as')) {
      state.unresolved = true;
      return end;
    }
    i += 1;
    if (wordIs(tokens[i], 'not') && wordIs(tokens[i + 1], 'materialized')) {
      i += 2;
    } else if (wordIs(tokens[i], 'materialized')) {
      i += 1;
    }
    if (tokens[i]?.type !== 'sym' || tokens[i].value !== '(') {
      state.unresolved = true;
      return end;
    }
    const close = matchParen(tokens, i);
    if (close < 0) {
      state.unresolved = true;
      return end;
    }
    const bodyScope = new Set(local);
    if (recursive) {
      bodyScope.add(cteName);
    }
    readQuery(tokens, i + 1, close, bodyScope, state);
    local.add(cteName);
    i = close + 1;
    if (tokens[i]?.type === 'sym' && tokens[i].value === ',') {
      i += 1;
      continue;
    }
    break;
  }
  return readQuery(tokens, i, end, local, state);
};

const readQuery = (tokens, i, end, scope, state) => {
  if (wordIs(tokens[i], 'explain')) {
    i += 1;
    if (wordIs(tokens[i], 'query')) {
      i += 1;
      if (wordIs(tokens[i], 'plan')) {
        i += 1;
      }
    } else if (wordIs(tokens[i], 'analyze')) {
      i += 1;
    }
  }
  if (wordIs(tokens[i], 'with')) {
    i += 1;
    const recursive = wordIs(tokens[i], 'recursive');
    if (recursive) {
      i += 1;
    }
    return readWith(tokens, i, end, scope, state, recursive);
  }
  if (tokens[i]?.type === 'sym' && tokens[i].value === '(') {
    const close = matchParen(tokens, i);
    if (close < 0 || close > end) {
      state.unresolved = true;
      return end;
    }
    readQuery(tokens, i + 1, close, scope, state);
    i = close + 1;
  } else if (wordIs(tokens[i], 'select')) {
    i = readSelect(tokens, i, end, scope, state);
  } else if (wordIs(tokens[i], 'table')) {
    i = readTableKeyword(tokens, i, end, scope, state);
  } else if (wordIs(tokens[i], 'show') || wordIs(tokens[i], 'describe') || wordIs(tokens[i], 'desc') || wordIs(tokens[i], 'pragma')) {
    state.unresolved = true;
    return end;
  } else if (i < end) {
    state.unresolved = true;
    return end;
  }
  while (i < end && tokens[i].type === 'word' && QUERY_BOUNDARY.has(tokens[i].value.toLowerCase())) {
    i += 1;
    if (wordIs(tokens[i], 'all') || wordIs(tokens[i], 'distinct')) {
      i += 1;
    }
    const next = readQuery(tokens, i, end, scope, state);
    if (next === i) {
      state.unresolved = true;
      break;
    }
    i = next;
  }
  return i;
};

const extractTableNames = sql => {
  const tokens = tokenize(sql);
  const state = { tables: new Set(), unresolved: false };
  if (tokens.length) {
    readQuery(tokens, 0, tokens.length, new Set(), state);
  }
  return { tables: [...state.tables], unresolved: state.unresolved };
};

/**
 * Validate read-only query SQL. Throws Error with message on reject.
 * @returns {{ sql: string, tables: string[], unresolved: boolean }}
 */
const assertReadOnlyQuerySql = rawSql => {
  const sql = stripSqlComments(rawSql);
  const masked = blankStrings(sql);
  if (!sql) {
    throw new Error('sql is required');
  }
  if (sql.includes(';')) {
    throw new Error('multiple statements are not allowed');
  }
  if (!ALLOWED_START.test(masked)) {
    throw new Error('only read-only queries are allowed (SELECT / WITH / EXPLAIN / SHOW / DESCRIBE / PRAGMA)');
  }
  if (WRITE_OR_DDL.test(masked) && !/^EXPLAIN\b/i.test(masked)) {
    if (!/^(SELECT|WITH|SHOW|DESCRIBE|DESC|PRAGMA)\b/i.test(masked)) {
      throw new Error('write or DDL statements are not allowed');
    }
    if (/\b(INSERT|UPDATE|DELETE|REPLACE|MERGE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE)\b/i.test(masked)) {
      throw new Error('write or DDL statements are not allowed');
    }
    if (/\bINTO\b/i.test(masked) && !/\bINSERT\b/i.test(masked)) {
      throw new Error('SELECT INTO is not allowed');
    }
  }
  if (/^PRAGMA\b/i.test(masked) && /\b(writable_schema|journal_mode\s*=|user_version\s*=)/i.test(masked)) {
    throw new Error('mutating PRAGMA is not allowed');
  }

  const extracted = extractTableNames(masked);
  return { sql, tables: extracted.tables, unresolved: extracted.unresolved };
};

module.exports = {
  assertReadOnlyQuerySql,
  extractTableNames,
  stripSqlComments
};
