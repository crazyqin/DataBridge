import { DatabaseSync } from 'node:sqlite'

const MIGRATIONS: Migration[] = [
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
  // Tenants. Everything that existed belongs to the default tenant 1, and every existing user becomes a platform
  // administrator and an administrator of it, so nobody loses access. Tables whose names were globally unique are
  // rebuilt with the uniqueness per tenant; the others only gain a column. Child tables (rows, logs of an API,
  // key grants) get their tenant through their parent. IDs stay global, so existing links and references keep working.
  {
    check: ['api', 'api_project', 'tenant_member', 'staff_member'],
    sql: `
  CREATE TABLE tenant (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    max_concurrent_queries INTEGER,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  INSERT INTO tenant (id, code, name, created_at, updated_at)
    VALUES (1, 'default', '默认空间', strftime('%Y-%m-%dT%H:%M:%fZ'), strftime('%Y-%m-%dT%H:%M:%fZ'));

  ALTER TABLE admin ADD COLUMN platform_admin INTEGER NOT NULL DEFAULT 0;
  UPDATE admin SET platform_admin = 1;
  CREATE TABLE tenant_member (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    username TEXT NOT NULL REFERENCES admin(username) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('ADMIN', 'MEMBER')),
    created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, username)
  );
  CREATE INDEX tenant_member_user ON tenant_member (username);
  INSERT INTO tenant_member (tenant_id, username, role, created_at) SELECT 1, username, 'ADMIN', created_at FROM admin;

  CREATE TABLE datasource_tenant (
    id INTEGER PRIMARY KEY,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id),
    name TEXT NOT NULL,
    host TEXT NOT NULL,
    port INTEGER NOT NULL,
    database TEXT NOT NULL,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    ssl TEXT NOT NULL,
    enabled INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, name)
  );
  INSERT INTO datasource_tenant (id, tenant_id, name, host, port, database, username, password, ssl, enabled, version, created_at, updated_at)
    SELECT id, 1, name, host, port, database, username, password, ssl, enabled, version, created_at, updated_at FROM datasource;
  DROP TABLE datasource;
  ALTER TABLE datasource_tenant RENAME TO datasource;

  CREATE TABLE connection_tenant (
    id INTEGER PRIMARY KEY, tenant_id INTEGER NOT NULL REFERENCES tenant(id), kind TEXT NOT NULL, name TEXT NOT NULL, config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, name)
  );
  INSERT INTO connection_tenant (id, tenant_id, kind, name, config, version, created_at, updated_at)
    SELECT id, 1, kind, name, config, version, created_at, updated_at FROM connection;
  DROP TABLE connection;
  ALTER TABLE connection_tenant RENAME TO connection;

  CREATE TABLE project_tenant (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id),
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (tenant_id, name)
  );
  INSERT INTO project_tenant (id, tenant_id, name, description, version, created_at, updated_at)
    SELECT id, 1, name, description, version, created_at, updated_at FROM project;
  -- Keep AUTOINCREMENT's high-water mark, so the IDs of deleted projects are not handed out again.
  DELETE FROM sqlite_sequence WHERE name = 'project_tenant';
  INSERT INTO sqlite_sequence (name, seq) SELECT 'project_tenant', seq FROM sqlite_sequence WHERE name = 'project';
  DROP TABLE project;
  ALTER TABLE project_tenant RENAME TO project;
  CREATE INDEX project_tenant ON project (tenant_id);

  CREATE TABLE staff_directory_tenant (
    tenant_id INTEGER PRIMARY KEY REFERENCES tenant(id), config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, snapshot_version INTEGER NOT NULL DEFAULT 0, synced_at TEXT
  );
  INSERT INTO staff_directory_tenant (tenant_id, config, version, snapshot_version, synced_at)
    SELECT 1, config, version, snapshot_version, synced_at FROM staff_directory;
  DROP TABLE staff_directory;
  ALTER TABLE staff_directory_tenant RENAME TO staff_directory;

  CREATE TABLE staff_member_tenant (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id), staff_no TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (tenant_id, staff_no)
  );
  INSERT INTO staff_member_tenant (tenant_id, staff_no, data) SELECT 1, staff_no, data FROM staff_member ORDER BY staff_no;
  DROP TABLE staff_member;
  ALTER TABLE staff_member_tenant RENAME TO staff_member;

  -- A column with a constant default is added without rewriting the rows, so even the log tables change at once.
  ALTER TABLE api ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX api_tenant ON api (tenant_id);
  ALTER TABLE api_key ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX api_key_tenant ON api_key (tenant_id);
  ALTER TABLE directory_sync ADD COLUMN tenant_id INTEGER NOT NULL DEFAULT 1;
  CREATE INDEX directory_sync_tenant ON directory_sync (tenant_id, id);
  -- NULL: a call that matched no API.
  ALTER TABLE request_log ADD COLUMN tenant_id INTEGER DEFAULT 1;
  UPDATE request_log SET tenant_id = NULL WHERE api_id IS NULL AND mode IS NOT 'DATASKILL';
  CREATE INDEX request_log_tenant ON request_log (tenant_id, at);
  -- NULL: sign-ins, accounts, tenants and complete exports, which belong to no tenant.
  ALTER TABLE audit_log ADD COLUMN tenant_id INTEGER;
  UPDATE audit_log SET tenant_id = 1 WHERE action NOT IN
    ('登录', '退出登录', '修改密码', '新增用户', '重置用户密码', '删除用户', '生成完整导出', '下载完整导出', '删除完整导出');
  CREATE INDEX audit_log_tenant ON audit_log (tenant_id, id);

  -- The database refuses references across tenants even if a code path forgets to check.
  CREATE TRIGGER api_tenant_insert BEFORE INSERT ON api
  WHEN NOT EXISTS (SELECT 1 FROM tenant WHERE id = NEW.tenant_id)
    OR (NEW.datasource_id IS NOT NULL AND (SELECT tenant_id FROM datasource WHERE id = NEW.datasource_id) IS NOT NEW.tenant_id)
    OR (NEW.auth_connection_id IS NOT NULL AND (SELECT tenant_id FROM connection WHERE id = NEW.auth_connection_id) IS NOT NEW.tenant_id)
    OR (NEW.xingchen_connection_id IS NOT NULL AND (SELECT tenant_id FROM connection WHERE id = NEW.xingchen_connection_id) IS NOT NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER api_tenant_update BEFORE UPDATE OF tenant_id, datasource_id, auth_connection_id, xingchen_connection_id ON api
  WHEN NEW.tenant_id IS NOT OLD.tenant_id
    OR (NEW.datasource_id IS NOT NULL AND (SELECT tenant_id FROM datasource WHERE id = NEW.datasource_id) IS NOT NEW.tenant_id)
    OR (NEW.auth_connection_id IS NOT NULL AND (SELECT tenant_id FROM connection WHERE id = NEW.auth_connection_id) IS NOT NEW.tenant_id)
    OR (NEW.xingchen_connection_id IS NOT NULL AND (SELECT tenant_id FROM connection WHERE id = NEW.xingchen_connection_id) IS NOT NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER api_key_tenant_insert BEFORE INSERT ON api_key WHEN NOT EXISTS (SELECT 1 FROM tenant WHERE id = NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER api_project_tenant BEFORE INSERT ON api_project
  WHEN (SELECT tenant_id FROM api WHERE id = NEW.api_id) IS NOT (SELECT tenant_id FROM project WHERE id = NEW.project_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER api_key_access_tenant BEFORE INSERT ON api_key_access
  WHEN (SELECT tenant_id FROM api WHERE id = NEW.api_id) IS NOT (SELECT tenant_id FROM api_key WHERE id = NEW.key_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER api_key_tenant_fixed BEFORE UPDATE OF tenant_id ON api_key WHEN NEW.tenant_id IS NOT OLD.tenant_id
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER datasource_tenant_fixed BEFORE UPDATE OF tenant_id ON datasource WHEN NEW.tenant_id IS NOT OLD.tenant_id
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER connection_tenant_fixed BEFORE UPDATE OF tenant_id ON connection WHEN NEW.tenant_id IS NOT OLD.tenant_id
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER project_tenant_fixed BEFORE UPDATE OF tenant_id ON project WHEN NEW.tenant_id IS NOT OLD.tenant_id
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;`,
  },
  // A platform administrator can share an identity service or a Xingchen platform with every tenant. Other tenants'
  // APIs may then refer to it; sharing cannot be withdrawn while they do. Studio connections are never shared.
  `ALTER TABLE connection ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
  DROP TRIGGER api_tenant_insert;
  DROP TRIGGER api_tenant_update;
  CREATE TRIGGER api_tenant_insert BEFORE INSERT ON api
  WHEN NOT EXISTS (SELECT 1 FROM tenant WHERE id = NEW.tenant_id)
    OR (NEW.datasource_id IS NOT NULL AND (SELECT tenant_id FROM datasource WHERE id = NEW.datasource_id) IS NOT NEW.tenant_id)
    OR (NEW.auth_connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM connection WHERE id = NEW.auth_connection_id
      AND (tenant_id = NEW.tenant_id OR (shared = 1 AND kind = 'EXTERNAL_AUTH'))))
    OR (NEW.xingchen_connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM connection WHERE id = NEW.xingchen_connection_id
      AND (tenant_id = NEW.tenant_id OR (shared = 1 AND kind = 'XINGCHEN'))))
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER api_tenant_update BEFORE UPDATE OF tenant_id, datasource_id, auth_connection_id, xingchen_connection_id ON api
  WHEN NEW.tenant_id IS NOT OLD.tenant_id
    OR (NEW.datasource_id IS NOT NULL AND (SELECT tenant_id FROM datasource WHERE id = NEW.datasource_id) IS NOT NEW.tenant_id)
    OR (NEW.auth_connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM connection WHERE id = NEW.auth_connection_id
      AND (tenant_id = NEW.tenant_id OR (shared = 1 AND kind = 'EXTERNAL_AUTH'))))
    OR (NEW.xingchen_connection_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM connection WHERE id = NEW.xingchen_connection_id
      AND (tenant_id = NEW.tenant_id OR (shared = 1 AND kind = 'XINGCHEN'))))
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER connection_unshare BEFORE UPDATE OF shared ON connection
  WHEN NEW.shared = 0 AND EXISTS (SELECT 1 FROM api WHERE (auth_connection_id = NEW.id OR xingchen_connection_id = NEW.id)
    AND tenant_id IS NOT NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;`,
  // A platform administrator can share one tenant's staff directory; each tenant then decides access either by its
  // own directory or by the shared one (directory_tenant_id). A directory in use elsewhere stays shared.
  `ALTER TABLE staff_directory ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
  CREATE UNIQUE INDEX staff_directory_shared ON staff_directory (shared) WHERE shared = 1;
  ALTER TABLE tenant ADD COLUMN directory_tenant_id INTEGER;
  CREATE TRIGGER tenant_directory BEFORE UPDATE OF directory_tenant_id ON tenant
  WHEN NEW.directory_tenant_id IS NOT NULL AND (NEW.directory_tenant_id = NEW.id
    OR NOT EXISTS (SELECT 1 FROM staff_directory WHERE tenant_id = NEW.directory_tenant_id AND shared = 1))
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER staff_directory_unshare BEFORE UPDATE OF shared ON staff_directory
  WHEN NEW.shared = 0 AND EXISTS (SELECT 1 FROM tenant WHERE directory_tenant_id = NEW.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;
  CREATE TRIGGER staff_directory_delete BEFORE DELETE ON staff_directory
  WHEN EXISTS (SELECT 1 FROM tenant WHERE directory_tenant_id = OLD.tenant_id)
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;`,
]

/**
 * A migration with check runs with foreign keys off, as SQLite's procedure for rebuilding a table that others refer
 * to requires (the pragma has no effect inside a transaction); the references of the listed tables are verified
 * before the commit.
 */
type Migration = string | { sql: string; check: string[] }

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
    const migration = MIGRATIONS[version]
    const { sql, check } = typeof migration === 'string' ? { sql: migration, check: undefined } : migration
    if (check) db.exec('PRAGMA foreign_keys = OFF')
    try {
      transaction(db, () => {
        db.exec(sql)
        for (const table of check ?? []) {
          if (db.prepare(`PRAGMA foreign_key_check(${table})`).get()) throw new Error(`Migration ${version + 1} left invalid references in ${table}`)
        }
        db.exec(`PRAGMA user_version = ${version + 1}`)
      })
    } finally {
      if (check) db.exec('PRAGMA foreign_keys = ON')
    }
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
