import { readFile } from 'node:fs/promises';

const TABLES = new Set(['restaurant_state', 'staff_users', 'staff_sessions', 'staff_login_limits', 'member_users', 'member_sessions', 'member_auth_limits']);
const NUMBER_COLUMNS = new Set(['version', 'auth_version', 'active', 'attempts', 'window_start', 'created_at', 'updated_at', 'expires_at', 'count']);
const STAFF_LOCK = 'SELECT pg_advisory_xact_lock(1969583750, 1)';
const MIGRATION_LOCK = 'SELECT pg_advisory_xact_lock(1969583750, 2)';
const STAFF_LIST_SQL = "SELECT COALESCE(json_agg(json_build_object('id', id, 'username', username, 'name', name, 'role', role, 'active', active)), '[]'::json)::text AS users FROM (SELECT id, username, name, role, active FROM staff_users ORDER BY created_at, username) AS staff_list";

// These statements are owned by the application. Values remain bound parameters;
// this adapter is never an SQL endpoint for browser-supplied queries.
function sqliteDialect(sql) {
  if (/\bjson_group_array\s*\(/i.test(sql)) {
    const expected = "SELECT json_group_array(json_object('id', id, 'username', username, 'name', name, 'role', role, 'active', active)) AS users FROM (SELECT id, username, name, role, active FROM staff_users ORDER BY created_at, username)";
    if (sql.trim() !== expected) throw new Error('不支援這個 SQLite JSON 查詢。');
    return STAFF_LIST_SQL;
  }
  const ignore = /^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i.test(sql);
  if (ignore) sql = sql.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+/i, 'INSERT INTO ') + ' ON CONFLICT DO NOTHING';
  const limits = /^\s*INSERT\s+INTO\s+(staff_login_limits|member_auth_limits)\b/i.exec(sql);
  if (limits && /\bON\s+CONFLICT\b/i.test(sql)) {
    const table = limits[1].toLowerCase();
    sql = sql.replace(/\bCASE\s+WHEN\s+window_start\b/gi, `CASE WHEN ${table}.window_start`)
      .replace(/\bELSE\s+attempts\s*\+/gi, `ELSE ${table}.attempts +`)
      .replace(/\bELSE\s+window_start\s+END\b/gi, `ELSE ${table}.window_start END`);
  }
  return sql;
}

function tokensOf(sql) {
  const tokens = [];
  for (let index = 0; index < sql.length;) {
    const start = index, character = sql[index];
    if (/\s/.test(character)) { while (index < sql.length && /\s/.test(sql[index])) index++; tokens.push({ kind: 'space', value: sql.slice(start, index) }); continue; }
    if (character === "'" || character === '"') {
      index++;
      let closed = false;
      while (index < sql.length) {
        if (sql[index++] !== character) continue;
        if (sql[index] === character) { index++; continue; }
        closed = true; break;
      }
      if (!closed) throw new Error('SQL 引號未完整結束。');
      tokens.push({ kind: character === "'" ? 'string' : 'quoted', value: sql.slice(start, index) }); continue;
    }
    if (character === ';' || character === '$' || (character === '-' && sql[index + 1] === '-') || (character === '/' && sql[index + 1] === '*')) throw new Error('只允許單一應用程式 SQL 查詢。');
    if (/[a-zA-Z_]/.test(character)) { while (index < sql.length && /[a-zA-Z0-9_]/.test(sql[index])) index++; tokens.push({ kind: 'word', value: sql.slice(start, index) }); continue; }
    tokens.push({ kind: 'symbol', value: character }); index++;
  }
  return tokens;
}

export function compilePostgresQuery(originalSql) {
  if (typeof originalSql !== 'string' || !originalSql.trim()) throw new Error('SQL 查詢不可為空。');
  const tokens = tokensOf(sqliteDialect(originalSql));
  const significant = tokens.map((token, index) => token.kind === 'space' ? null : index).filter(index => index !== null);
  const operation = tokens[significant[0]]?.value.toUpperCase();
  if (!['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(operation)) throw new Error('只允許應用程式資料查詢與更新。');
  let parameterCount = 0, serializeStaff = false, foundTable = false;
  for (let offset = 0; offset < significant.length; offset++) {
    const token = tokens[significant[offset]];
    if (token.kind === 'symbol' && token.value === '?') { token.value = '$' + ++parameterCount; continue; }
    if (token.kind !== 'word' || !['FROM', 'JOIN', 'INTO', 'UPDATE'].includes(token.value.toUpperCase())) continue;
    if (token.value.toUpperCase() === 'UPDATE' && offset !== 0) continue; // ON CONFLICT DO UPDATE SET is not a table reference.
    const next = tokens[significant[offset + 1]];
    if (next?.value === '(' && token.value.toUpperCase() === 'FROM') continue;
    if (!next || !['word', 'quoted'].includes(next.kind)) throw new Error('不支援這個資料表查詢。');
    const name = next.kind === 'quoted' ? next.value.slice(1, -1).replaceAll('""', '"') : next.value.toLowerCase();
    if (!TABLES.has(name) || tokens[significant[offset + 2]]?.value === '.') throw new Error('只允許 restaurant 私有資料表。');
    next.value = 'restaurant.' + name;
    foundTable = true;
    if (name === 'staff_users' && ((['INSERT', 'UPDATE'].includes(operation) && ['INTO', 'UPDATE'].includes(token.value.toUpperCase())) || (operation === 'DELETE' && offset === 1 && token.value.toUpperCase() === 'FROM'))) serializeStaff = true;
  }
  if (!foundTable) throw new Error('查詢必須使用 restaurant 私有資料表。');
  return { text: tokens.map(token => token.value).join(''), parameterCount, serializeStaff };
}

function parameters(args, expected) {
  if (args.length !== expected) throw new Error('SQL 參數數量不正確。');
  for (const value of args) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'bigint') continue;
    if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) continue;
    throw new Error('SQL 參數必須是有效的基本資料。');
  }
  return args;
}
function normalizedRow(row) {
  if (!row) return null;
  const result = { ...row };
  for (const [name, value] of Object.entries(result)) {
    if (!NUMBER_COLUMNS.has(name) || value === null) continue;
    if (typeof value === 'number') { if (!Number.isSafeInteger(value)) throw new Error('資料庫整數超過安全範圍。'); continue; }
    if ((typeof value !== 'string' && typeof value !== 'bigint') || !/^-?\d+$/.test(String(value))) throw new Error('資料庫整數格式不正確。');
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric)) throw new Error('資料庫整數超過安全範圍。');
    result[name] = numeric;
  }
  return result;
}
async function transaction(pool, lock, operation) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // A separate statement obtains its Read Committed snapshot after the lock.
    await client.query(lock);
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* Preserve the original failure. */ }
    throw error;
  } finally { await client.release(); }
}

export function wrapPostgresPool(pool) {
  if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') throw new Error('PostgreSQL pool 介面不正確。');
  return { prepare(sql) {
    const compiled = compilePostgresQuery(sql);
    return { bind(...args) {
      parameters(args, compiled.parameterCount);
      const execute = () => compiled.serializeStaff
        ? transaction(pool, STAFF_LOCK, client => client.query(compiled.text, args))
        : pool.query(compiled.text, args);
      return {
        async first() { const result = await execute(); return normalizedRow(result.rows?.[0]); },
        async run() {
          const result = await execute();
          if (!Number.isSafeInteger(result.rowCount) || result.rowCount < 0) throw new Error('資料庫更新結果不正確。');
          return { success: true, meta: { changes: result.rowCount } };
        },
      };
    } };
  } };
}

export function postgresPoolOptions(databaseUrl, options = {}) {
  let url;
  try { url = new URL(databaseUrl); } catch { throw new Error('線上資料庫連線網址不正確。'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.username || !url.password) throw new Error('請設定完整的 PostgreSQL 連線網址。');
  // pg-connection-string SSL options can replace Pool.ssl. Remove every such
  // option before enforcing certificate verification in the driver config.
  for (const name of [...url.searchParams.keys()]) if (name.toLowerCase().startsWith('ssl') || name.toLowerCase() === 'uselibpqcompat') url.searchParams.delete(name);
  const max = options.max ?? 3;
  if (!Number.isInteger(max) || max < 1 || max > 5) throw new Error('線上資料庫連線池請使用 1～5 個連線。');
  if (options.ca !== undefined && (typeof options.ca !== 'string' || !options.ca.trim())) throw new Error('資料庫憑證內容不正確。');
  return {
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true, ...(options.ca ? { ca: options.ca } : {}) },
    max, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000,
    query_timeout: 15000, statement_timeout: 15000,
    application_name: 'jiedezhu', allowExitOnIdle: true,
  };
}

export async function openPostgresDatabase(databaseUrl, options = {}) {
  const config = postgresPoolOptions(databaseUrl, options);
  const { Pool } = await import('pg');
  const pool = new Pool(config);
  // Connection errors are reported through subsequent operations without logging
  // connection strings, passwords, or the driver's potentially sensitive detail.
  pool.on('error', () => {});
  try { await pool.query('SELECT 1'); }
  catch {
    await pool.end();
    throw new Error('線上資料庫連線失敗，請確認連線設定、網路及驗證憑證。');
  }
  return { db: wrapPostgresPool(pool), close: () => pool.end(), applyMigration: () => applyPostgresMigration(pool) };
}

// This explicit helper never runs during open/startup and never reads SQLite.
// Its bundled SQL only adds this application's private schema and tables.
export async function applyPostgresMigration(pool) {
  const sql = await readFile(new URL('../supabase/migrations/0001_restaurant.sql', import.meta.url), 'utf8');
  await transaction(pool, MIGRATION_LOCK, client => client.query(sql));
  return { success: true };
}
