import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export function wrapDatabase(sqlite) {
  const staffBranches = sqlite.prepare("SELECT name FROM pragma_table_info('staff_users') WHERE name = 'branch_id'").get() !== undefined;
  return { staffBranches, prepare(sql) {
    const stmt = sqlite.prepare(sql);
    return { bind(...args) { return {
      async first() { return stmt.get(...args) ?? null; },
      async run() { const result = stmt.run(...args); return { success: true, meta: { changes: Number(result.changes) } }; },
    }; } };
  } };
}
export function openLocalDatabase(root, dataRoot = root) {
  mkdirSync(resolve(dataRoot, '.data'), { recursive: true });
  const sqlite = new DatabaseSync(resolve(dataRoot, '.data/restaurant.sqlite'));
  sqlite.exec('PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY);');
  const journal = JSON.parse(readFileSync(resolve(root, 'drizzle/meta/_journal.json'), 'utf8'));
  for (const entry of journal.entries) {
    if (sqlite.prepare('SELECT name FROM local_migrations WHERE name = ?').get(entry.tag)) continue;
    sqlite.exec('BEGIN IMMEDIATE');
    try { sqlite.exec(readFileSync(resolve(root, 'drizzle', entry.tag + '.sql'), 'utf8')); sqlite.prepare('INSERT INTO local_migrations (name) VALUES (?)').run(entry.tag); sqlite.exec('COMMIT'); }
    catch (error) { sqlite.exec('ROLLBACK'); throw error; }
  }
  return { db: wrapDatabase(sqlite), close: () => sqlite.close() };
}
