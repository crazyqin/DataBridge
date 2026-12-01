import { DatabaseSync } from 'node:sqlite'

const MIGRATIONS = [
  `
  CREATE TABLE admin (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE api_key (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    last_used_at TEXT
  );
  CREATE TABLE datasource (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    database TEXT NOT NULL,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    ssl TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE api (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    code TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    method TEXT NOT NULL,
    auth TEXT NOT NULL,
    user_agents TEXT NOT NULL,
    mode TEXT NOT NULL,
    datasource_id INTEGER REFERENCES datasource(id),
    sql_text TEXT,
    params TEXT NOT NULL,
    fields TEXT NOT NULL,
    filters TEXT NOT NULL,
    key_fields TEXT NOT NULL,
    cron TEXT,
    allow_empty INTEGER NOT NULL,
    timeout_seconds INTEGER NOT NULL,
    max_rows INTEGER NOT NULL,
    enabled INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    sync_at TEXT,
    sync_status TEXT,
    sync_count INTEGER,
    sync_error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (path, method)
  );
  CREATE TABLE api_row (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    row_key TEXT NOT NULL,
    data TEXT NOT NULL,
    position INTEGER NOT NULL,
    sort INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (api_id, row_key)
  );
  CREATE INDEX api_row_order ON api_row (api_id, sort, position);
  CREATE TABLE request_log (
    id INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL,
    at TEXT NOT NULL,
    api_id INTEGER,
    mode TEXT,
    elapsed_ms INTEGER NOT NULL,
    row_count INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    error TEXT
  );
  CREATE INDEX request_log_at ON request_log (at);
  `,
  `ALTER TABLE api_row ADD COLUMN remark TEXT NOT NULL DEFAULT '';`,
  `
  ALTER TABLE api ADD COLUMN cron_timezone TEXT;
  CREATE TABLE sync_log (
    id INTEGER PRIMARY KEY,
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    row_count INTEGER,
    error TEXT
  );
  CREATE INDEX sync_log_api_id ON sync_log (api_id, id DESC);
  `,
  `ALTER TABLE api ADD COLUMN external_auth TEXT;`,
  `CREATE TABLE request_auth_log (
    log_id INTEGER PRIMARY KEY REFERENCES request_log(id) ON DELETE CASCADE,
    detail TEXT NOT NULL
  );`,
  `ALTER TABLE api ADD COLUMN xingchen TEXT;`,
  `CREATE TABLE connection (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  ALTER TABLE api ADD COLUMN auth_connection_id INTEGER REFERENCES connection(id) ON DELETE RESTRICT;
  ALTER TABLE api ADD COLUMN xingchen_connection_id INTEGER REFERENCES connection(id) ON DELETE RESTRICT;
  CREATE INDEX api_auth_connection ON api(auth_connection_id);
  CREATE INDEX api_xingchen_connection ON api(xingchen_connection_id);`,
  `ALTER TABLE request_log ADD COLUMN method TEXT;
  ALTER TABLE request_log ADD COLUMN path TEXT;
  ALTER TABLE request_log ADD COLUMN status INTEGER;
  CREATE TABLE request_detail_log (
    log_id INTEGER PRIMARY KEY REFERENCES request_log(id) ON DELETE CASCADE,
    detail TEXT NOT NULL
  );`,
  `CREATE TABLE project (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  ALTER TABLE api ADD COLUMN project_version INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE api_project (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    PRIMARY KEY (api_id, project_id)
  );
  CREATE INDEX api_project_project ON api_project(project_id);`,
  `CREATE TABLE api_key_scoped (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, last_used_at TEXT,
    version INTEGER NOT NULL DEFAULT 1
  );
  INSERT INTO api_key_scoped (id, name, prefix, hash, created_at, last_used_at)
    SELECT id, name, prefix, hash, created_at, last_used_at FROM api_key;
  DROP TABLE api_key;
  ALTER TABLE api_key_scoped RENAME TO api_key;
  CREATE TABLE api_key_access (
    key_id INTEGER NOT NULL REFERENCES api_key(id) ON DELETE CASCADE,
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    PRIMARY KEY (key_id, api_id)
  );
  CREATE INDEX api_key_access_api ON api_key_access(api_id);
  CREATE TRIGGER api_key_access_delete BEFORE DELETE ON api BEGIN
    UPDATE api_key SET version = version + 1 WHERE id IN (SELECT key_id FROM api_key_access WHERE api_id = OLD.id);
  END;
  CREATE TRIGGER api_key_access_auth BEFORE UPDATE OF auth ON api WHEN OLD.auth = 'API_KEY' AND NEW.auth <> 'API_KEY' BEGIN
    UPDATE api_key SET version = version + 1 WHERE id IN (SELECT key_id FROM api_key_access WHERE api_id = OLD.id);
    DELETE FROM api_key_access WHERE api_id = OLD.id;
  END;`,
  `ALTER TABLE api ADD COLUMN access_policy TEXT NOT NULL DEFAULT '{"enabled":false,"staffBinding":"","allow":[],"deny":[]}';
  CREATE TABLE staff_directory (
    id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, snapshot_version INTEGER NOT NULL DEFAULT 0, synced_at TEXT
  );
  CREATE TABLE staff_member (staff_no TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE directory_sync (
    id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
    trigger TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, error TEXT, candidate TEXT,
    config_version INTEGER NOT NULL, source_version INTEGER NOT NULL, baseline_version INTEGER NOT NULL
  );`,
  // Stored rows are kept per generation: a sync writes a new generation in short transactions and then
  // switches api.row_generation to it. api_row_filter holds each filter field's comparison key per row.
  `CREATE TABLE api_row_generation (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL DEFAULT 0,
    row_key TEXT NOT NULL,
    data TEXT NOT NULL,
    position INTEGER NOT NULL,
    sort INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    remark TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (api_id, generation, row_key)
  );
  -- Rows of a missing API cannot be read and would fail the new foreign key. Copied in key order, so the new
  -- primary key is filled sequentially (about twice as fast for large tables).
  INSERT INTO api_row_generation (api_id, row_key, data, position, sort, version, updated_at, remark)
    SELECT api_id, row_key, data, position, sort, version, updated_at, remark FROM api_row WHERE api_id IN (SELECT id FROM api)
    ORDER BY api_id, row_key;
  DROP TABLE api_row;
  ALTER TABLE api_row_generation RENAME TO api_row;
  CREATE INDEX api_row_order ON api_row (api_id, generation, sort IS NULL, sort, position);
  CREATE TABLE api_row_filter (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    row_key TEXT NOT NULL,
    PRIMARY KEY (api_id, generation, name, value, row_key)
  ) WITHOUT ROWID;
  ALTER TABLE api ADD COLUMN row_generation INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE api ADD COLUMN row_filters TEXT;`,
  // Every account in admin has the same rights; audit_log records who did what. Usernames are kept as plain
  // text, so the history survives deleting the account.
  `ALTER TABLE admin ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
  ALTER TABLE admin ADD COLUMN last_login_at TEXT;
  UPDATE admin SET created_at = updated_at;
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    status INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    error TEXT,
    client TEXT,
    request_id TEXT NOT NULL
  );
  CREATE INDEX audit_log_at ON audit_log (at);
  CREATE INDEX audit_log_user ON audit_log (username, id);`,
]

export type Db = DatabaseSync

export function openDb(file: string): Db {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  if (current > MIGRATIONS.length) {
    db.close()
    throw new Error(`${file} has schema version ${current}, newer than this build supports (${MIGRATIONS.length}); run a newer DataBridge release`)
  }
  for (let version = current; version < MIGRATIONS.length; version++) {
    transaction(db, () => {
      db.exec(MIGRATIONS[version])
      db.exec(`PRAGMA user_version = ${version + 1}`)
    })
  }
  return db
}

/** Runs fn atomically. SQLite calls are synchronous, so nothing else interleaves with it. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export const now = () => new Date().toISOString()
