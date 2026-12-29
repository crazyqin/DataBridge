import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** The oldest schema this release upgrades: DataBridge 1.10.0. Older databases go through 1.12.0 first. */
const BASELINE_VERSION = 13

/** The 1.10.0 schema; a new database starts here and then takes every migration, like an upgraded one. */
const BASELINE = `
  CREATE TABLE admin (
    username TEXT PRIMARY KEY,
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT '',
    last_login_at TEXT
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
  CREATE TABLE connection (
    id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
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
    cron_timezone TEXT,
    external_auth TEXT,
    xingchen TEXT,
    auth_connection_id INTEGER REFERENCES connection(id) ON DELETE RESTRICT,
    xingchen_connection_id INTEGER REFERENCES connection(id) ON DELETE RESTRICT,
    project_version INTEGER NOT NULL DEFAULT 1,
    access_policy TEXT NOT NULL DEFAULT '{"enabled":false,"staffBinding":"","allow":[],"deny":[]}',
    row_generation INTEGER NOT NULL DEFAULT 0,
    row_filters TEXT,
    UNIQUE (path, method)
  );
  CREATE INDEX api_auth_connection ON api (auth_connection_id);
  CREATE INDEX api_xingchen_connection ON api (xingchen_connection_id);
  -- Stored rows are kept per generation: a sync writes a new generation in short transactions and then switches
  -- api.row_generation to it. api_row_filter holds each filter field's comparison key per row.
  CREATE TABLE api_row (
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
  CREATE INDEX api_row_order ON api_row (api_id, generation, sort IS NULL, sort, position);
  CREATE TABLE api_row_filter (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    name TEXT NOT NULL,
    value TEXT NOT NULL,
    row_key TEXT NOT NULL,
    PRIMARY KEY (api_id, generation, name, value, row_key)
  ) WITHOUT ROWID;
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
  CREATE TABLE project (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE TABLE api_project (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    PRIMARY KEY (api_id, project_id)
  );
  CREATE INDEX api_project_project ON api_project (project_id);
  CREATE TABLE api_key (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL, last_used_at TEXT,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE api_key_access (
    key_id INTEGER NOT NULL REFERENCES api_key(id) ON DELETE CASCADE,
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    PRIMARY KEY (key_id, api_id)
  );
  CREATE INDEX api_key_access_api ON api_key_access (api_id);
  CREATE TRIGGER api_key_access_delete BEFORE DELETE ON api BEGIN
    UPDATE api_key SET version = version + 1 WHERE id IN (SELECT key_id FROM api_key_access WHERE api_id = OLD.id);
  END;
  CREATE TRIGGER api_key_access_auth BEFORE UPDATE OF auth ON api WHEN OLD.auth = 'API_KEY' AND NEW.auth <> 'API_KEY' BEGIN
    UPDATE api_key SET version = version + 1 WHERE id IN (SELECT key_id FROM api_key_access WHERE api_id = OLD.id);
    DELETE FROM api_key_access WHERE api_id = OLD.id;
  END;
  CREATE TABLE staff_directory (
    id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, snapshot_version INTEGER NOT NULL DEFAULT 0, synced_at TEXT
  );
  CREATE TABLE staff_member (staff_no TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE directory_sync (
    id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL, finished_at TEXT,
    trigger TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, error TEXT, candidate TEXT,
    config_version INTEGER NOT NULL, source_version INTEGER NOT NULL, baseline_version INTEGER NOT NULL
  );
  CREATE TABLE request_log (
    id INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL,
    at TEXT NOT NULL,
    api_id INTEGER,
    mode TEXT,
    elapsed_ms INTEGER NOT NULL,
    row_count INTEGER NOT NULL,
    ok INTEGER NOT NULL,
    error TEXT,
    method TEXT,
    path TEXT,
    status INTEGER
  );
  CREATE INDEX request_log_at ON request_log (at);
  CREATE TABLE request_auth_log (
    log_id INTEGER PRIMARY KEY REFERENCES request_log(id) ON DELETE CASCADE,
    detail TEXT NOT NULL
  );
  CREATE TABLE request_detail_log (
    log_id INTEGER PRIMARY KEY REFERENCES request_log(id) ON DELETE CASCADE,
    detail TEXT NOT NULL
  );
  -- Usernames are kept as plain text, so the history survives deleting the account.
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
  CREATE INDEX audit_log_user ON audit_log (username, id);`

/** Migration i takes the schema from version BASELINE_VERSION + i to BASELINE_VERSION + i + 1. */
const MIGRATIONS: Migration[] = [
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
  // Identity and platform settings live only in shared connections; 1.10.0 had already moved the per-API copies there.
  `ALTER TABLE api DROP COLUMN external_auth;`,
  // SQL APIs run statements written by the caller. Their calls are limited per database (host:port/database, across
  // tenants), per tenant and per person; a database or a tenant may have a limit of its own.
  `ALTER TABLE api ADD COLUMN search_path TEXT;
  ALTER TABLE tenant ADD COLUMN max_concurrent_sql INTEGER;
  CREATE TABLE sql_setting (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    database_limit INTEGER NOT NULL,
    tenant_limit INTEGER NOT NULL,
    user_limit INTEGER NOT NULL,
    queue_seconds INTEGER NOT NULL,
    queue_max INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT
  );
  INSERT INTO sql_setting (id, database_limit, tenant_limit, user_limit, queue_seconds, queue_max) VALUES (1, 8, 3, 2, 10, 50);
  CREATE TABLE sql_database_limit (database_key TEXT PRIMARY KEY, max_concurrent INTEGER NOT NULL);`,
  // An SQL API result is held in memory while it is sent; its size is limited as well as its rows.
  `ALTER TABLE sql_setting ADD COLUMN max_result_mb INTEGER NOT NULL DEFAULT 10;
  ALTER TABLE sql_setting ADD COLUMN max_row_mb INTEGER NOT NULL DEFAULT 2;`,
  // API IDs are never handed out again: call logs keep the ID of a deleted API, and a new API with that ID would take
  // over its history. INTEGER PRIMARY KEY reuses the largest ID after a delete, so new APIs take their ID from this
  // counter, which starts above every ID the logs know (rebuilding api with AUTOINCREMENT would mean recreating its
  // triggers and indexes). A snapshot also remembers the key fields its row keys were made with: after they change,
  // the next sync carries no remarks or manual order over, since equal key values no longer mean the same record.
  `CREATE TABLE api_sequence (id INTEGER PRIMARY KEY CHECK (id = 1), last_id INTEGER NOT NULL);
  INSERT INTO api_sequence (id, last_id) SELECT 1, max(coalesce((SELECT max(id) FROM api), 0),
    coalesce((SELECT max(api_id) FROM request_log), 0), coalesce((SELECT max(api_id) FROM sync_log), 0));
  ALTER TABLE api ADD COLUMN row_key_fields TEXT;
  UPDATE api SET row_key_fields = key_fields WHERE mode = 'SNAPSHOT';`,
  // Product tours, per user and tenant. Accounts that already exist have found their way around, so their welcome
  // does not open by itself; it stays available from the menu.
  `CREATE TABLE user_tour (
    tenant_id INTEGER NOT NULL REFERENCES tenant(id) ON DELETE CASCADE,
    username TEXT NOT NULL REFERENCES admin(username) ON DELETE CASCADE,
    tour TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('NOT_STARTED', 'IN_PROGRESS', 'PAUSED', 'SKIPPED', 'COMPLETED')),
    step INTEGER NOT NULL DEFAULT 0,
    api_id INTEGER,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, username, tour)
  );
  CREATE INDEX user_tour_user ON user_tour (username);
  INSERT INTO user_tour (tenant_id, username, tour, status, updated_at)
    SELECT tenant_id, username, 'hello', 'SKIPPED', strftime('%Y-%m-%dT%H:%M:%fZ') FROM tenant_member;`,
  // 2.4.0: where each sync's time went (JSON, see SyncStats); earlier syncs have none.
  `ALTER TABLE sync_log ADD COLUMN stats TEXT;`,
  // 2.4.0: filter indexes are kept per field and type, apart from the data's generation, so a filter change builds only
  // the missing fields' indexes without copying the rows. api_row_index says which indexes are complete. The keys of
  // each API's current generation carry over with the type api.row_filters recorded for them; other keys (generations
  // being written or removed) are dropped, and api.row_filters is no longer used. APIs being deleted are recorded in
  // api_removal, so that a restart finishes removing their rows.
  {
    check: ['api_row_filter', 'api_row_index', 'api_removal'],
    sql: `CREATE TABLE api_row_filter_v24 (
      api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      value TEXT NOT NULL,
      row_key TEXT NOT NULL,
      PRIMARY KEY (api_id, generation, name, type, value, row_key)
    ) WITHOUT ROWID;
    INSERT INTO api_row_filter_v24 (api_id, generation, name, type, value, row_key)
      SELECT f.api_id, f.generation, f.name, json_extract(j.value, '$[1]'), f.value, f.row_key
      FROM api a JOIN json_each(CASE WHEN json_valid(a.row_filters) THEN a.row_filters ELSE '[]' END) j
      JOIN api_row_filter f ON f.api_id = a.id AND f.generation = a.row_generation AND f.name = json_extract(j.value, '$[0]')
      WHERE json_extract(j.value, '$[1]') IS NOT NULL;
    DROP TABLE api_row_filter;
    ALTER TABLE api_row_filter_v24 RENAME TO api_row_filter;
    CREATE TABLE api_row_index (
      api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
      generation INTEGER NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('READY', 'BUILDING', 'NEEDS_SYNC', 'FAILED', 'RETIRED')),
      rows INTEGER NOT NULL DEFAULT 0,
      built INTEGER NOT NULL DEFAULT 0,
      started_at TEXT,
      finished_at TEXT,
      error TEXT,
      PRIMARY KEY (api_id, generation, name, type)
    );
    INSERT INTO api_row_index (api_id, generation, name, type, status, rows, built, finished_at)
      SELECT a.id, a.row_generation, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), 'READY', counts.n, counts.n,
        strftime('%Y-%m-%dT%H:%M:%fZ')
      FROM api a JOIN json_each(CASE WHEN json_valid(a.row_filters) THEN a.row_filters ELSE '[]' END) j
      JOIN (SELECT api_id, generation, count(*) AS n FROM api_row GROUP BY api_id, generation) counts
        ON counts.api_id = a.id AND counts.generation = a.row_generation
      WHERE json_extract(j.value, '$[1]') IS NOT NULL;
    -- Generations without rows (a new or emptied API) have nothing to index.
    INSERT OR IGNORE INTO api_row_index (api_id, generation, name, type, status, finished_at)
      SELECT a.id, a.row_generation, json_extract(j.value, '$[0]'), json_extract(j.value, '$[1]'), 'READY', strftime('%Y-%m-%dT%H:%M:%fZ')
      FROM api a JOIN json_each(CASE WHEN json_valid(a.row_filters) THEN a.row_filters ELSE '[]' END) j
      WHERE json_extract(j.value, '$[1]') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM api_row r WHERE r.api_id = a.id AND r.generation = a.row_generation);
    CREATE TABLE api_removal (api_id INTEGER PRIMARY KEY REFERENCES api(id) ON DELETE CASCADE, started_at TEXT NOT NULL);`,
  },
  // 2.4.0: call details may be stored compressed (see log-codec.ts), so the API name a call was made under is kept with
  // the call itself for the log list. Details can be kept for less time than calls: request_expired and auth_expired
  // mark calls whose details went that way, to tell them from calls that never had any. log_setting holds how long each
  // kind of record is kept (filled in at start, see LogSettings); background_job the state of resumable jobs.
  `ALTER TABLE request_log ADD COLUMN api_name TEXT;
  ALTER TABLE request_log ADD COLUMN request_expired INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE request_log ADD COLUMN auth_expired INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE log_setting (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    request_days INTEGER NOT NULL,
    success_detail_days INTEGER NOT NULL,
    failure_detail_days INTEGER NOT NULL,
    auth_detail_days INTEGER NOT NULL,
    sync_days INTEGER NOT NULL,
    audit_days INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT
  );
  CREATE TABLE background_job (
    name TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    cursor INTEGER NOT NULL DEFAULT 0,
    processed INTEGER NOT NULL DEFAULT 0,
    bytes_before INTEGER NOT NULL DEFAULT 0,
    bytes_after INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    updated_at TEXT,
    finished_at TEXT,
    error TEXT,
    result TEXT
  );`,
  // 2.4.0: realtime APIs may let identical calls in flight share one query (see Flights); off unless switched on.
  `ALTER TABLE api ADD COLUMN coalesce_requests INTEGER NOT NULL DEFAULT 0;`,
  // 2.4.0: online backups (see Backups).
  `CREATE TABLE db_backup (
    id INTEGER PRIMARY KEY,
    filename TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('RUNNING', 'READY', 'FAILED')),
    stage TEXT,
    check_mode TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT NOT NULL,
    finished_at TEXT,
    snapshot_at TEXT,
    schema_version INTEGER,
    app_version TEXT,
    check_result TEXT,
    check_ok INTEGER,
    db_bytes INTEGER,
    db_sha256 TEXT,
    archive_bytes INTEGER,
    archive_sha256 TEXT,
    error TEXT
  );`,
  // 2.5.0: calls of SQL APIs are kept, with the statement each ran, for their own period (see LogSettings): an audit
  // record of what was read, separate from the shorter retention of other calls.
  `ALTER TABLE log_setting ADD COLUMN sql_days INTEGER NOT NULL DEFAULT 3650;`,
  // 2.5.0: tests of SQL APIs in the editor are kept in the call log like calls, with the administrator who ran them.
  // sql_days 0 keeps calls of SQL APIs for good.
  `ALTER TABLE request_log ADD COLUMN test_by TEXT;`,
  // 2.6.0: allow and deny rules kept once for many APIs (see AccessRuleSets). An API refers to a set by ruleSetId in
  // its access_policy; a set is not deleted while one does.
  `CREATE TABLE access_rule_set (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id),
    name TEXT NOT NULL COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    rules TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT,
    UNIQUE (tenant_id, name)
  );
  CREATE TRIGGER access_rule_set_tenant_fixed BEFORE UPDATE OF tenant_id ON access_rule_set WHEN NEW.tenant_id IS NOT OLD.tenant_id
  BEGIN SELECT RAISE(ABORT, 'cross-tenant reference'); END;`,
  // 2.6.0: every version of a rule set, kept for good, so that a logged call's rule set and version lead to the rules
  // that decided it (see AccessRuleSets.version); also after the set changed or was deleted. Rows are never changed and
  // only a tenant being deleted loses them; retention leaves them alone. The sets that exist get their current version
  // (BASELINE); earlier versions were not kept and are not made up.
  `CREATE TABLE access_rule_set_version (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id),
    rule_set_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('CREATE', 'UPDATE', 'RESTORE', 'DELETE', 'BASELINE')),
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    rules TEXT NOT NULL,
    apis TEXT NOT NULL,
    restored_from INTEGER,
    changed_by TEXT,
    changed_at TEXT NOT NULL,
    recorded_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX access_rule_set_version_number ON access_rule_set_version (rule_set_id, version) WHERE action != 'DELETE';
  CREATE INDEX access_rule_set_version_tenant ON access_rule_set_version (tenant_id, rule_set_id);
  CREATE TRIGGER access_rule_set_version_fixed BEFORE UPDATE ON access_rule_set_version
  BEGIN SELECT RAISE(ABORT, 'rule set versions are read-only'); END;
  CREATE TRIGGER access_rule_set_version_kept BEFORE DELETE ON access_rule_set_version
  WHEN EXISTS (SELECT 1 FROM tenant WHERE id = OLD.tenant_id AND status != 'DELETING')
  BEGIN SELECT RAISE(ABORT, 'rule set versions are read-only'); END;
  INSERT INTO access_rule_set_version (tenant_id, rule_set_id, version, action, name, description, rules, apis, changed_by, changed_at, recorded_at)
    SELECT s.tenant_id, s.id, s.version, 'BASELINE', s.name, s.description, s.rules,
      (SELECT json_group_array(json_object('id', a.id, 'name', a.name, 'mode', a.mode, 'enabled', json(CASE a.enabled WHEN 1 THEN 'true' ELSE 'false' END)))
        FROM api a WHERE a.tenant_id = s.tenant_id AND json_extract(a.access_policy, '$.ruleSetId') = s.id),
      s.updated_by, s.updated_at, strftime('%Y-%m-%dT%H:%M:%fZ')
    FROM access_rule_set s ORDER BY s.id;`,
  // 2.8.0: agents manage APIs under /agent/v1 with their owner's identity service credential (see AgentSettings). The
  // staff number the service returns finds the account by admin.staff_no; accounts that exist get none, since a username
  // that looks like a staff number may not be one. audit_log tells changes made by agents from those made on the pages.
  // api_version keeps every configuration an API had from now on, as it is stored (a Xingchen application's settings
  // stay encrypted), like access_rule_set_version: read-only, and kept after the API is deleted.
  `ALTER TABLE admin ADD COLUMN staff_no TEXT;
  CREATE UNIQUE INDEX admin_staff_no ON admin (staff_no) WHERE staff_no IS NOT NULL;
  CREATE TABLE agent_setting (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    auth_connection_id INTEGER REFERENCES connection(id),
    staff_binding TEXT NOT NULL DEFAULT '',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT
  );
  INSERT INTO agent_setting (id) VALUES (1);
  ALTER TABLE audit_log ADD COLUMN channel TEXT NOT NULL DEFAULT 'WEB';
  ALTER TABLE audit_log ADD COLUMN staff_no TEXT;
  CREATE TABLE api_version (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenant(id),
    api_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('BASELINE', 'CREATE', 'UPDATE', 'ENABLE', 'DISABLE', 'RESTORE', 'DELETE')),
    config TEXT NOT NULL,
    channel TEXT NOT NULL CHECK (channel IN ('WEB', 'AGENT')),
    changed_by TEXT,
    changed_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX api_version_number ON api_version (api_id, version);
  CREATE INDEX api_version_tenant ON api_version (tenant_id, api_id);
  CREATE TRIGGER api_version_fixed BEFORE UPDATE ON api_version
  BEGIN SELECT RAISE(ABORT, 'API versions are read-only'); END;
  CREATE TRIGGER api_version_kept BEFORE DELETE ON api_version
  WHEN EXISTS (SELECT 1 FROM tenant WHERE id = OLD.tenant_id AND status != 'DELETING')
  BEGIN SELECT RAISE(ABORT, 'API versions are read-only'); END;
  INSERT INTO api_version (tenant_id, api_id, version, action, config, channel, changed_by, changed_at)
    SELECT tenant_id, id, version, 'BASELINE', json_object('name', name, 'code', code, 'path', path, 'method', method, 'mode', mode,
      'enabled', json(CASE enabled WHEN 1 THEN 'true' ELSE 'false' END), 'auth', auth, 'authConnectionId', auth_connection_id,
      'accessPolicy', json(access_policy), 'userAgents', json(user_agents), 'datasourceId', datasource_id, 'sql', sql_text,
      'searchPath', search_path, 'params', json(params), 'fields', json(fields), 'filters', json(filters), 'keyFields', json(key_fields),
      'cron', cron, 'cronTimezone', cron_timezone, 'allowEmpty', json(CASE allow_empty WHEN 1 THEN 'true' ELSE 'false' END),
      'timeoutSeconds', timeout_seconds, 'maxRows', max_rows, 'coalesce', json(CASE coalesce_requests WHEN 1 THEN 'true' ELSE 'false' END),
      'xingchenConnectionId', xingchen_connection_id, 'xingchen', xingchen), 'WEB', NULL, strftime('%Y-%m-%dT%H:%M:%fZ')
    FROM api ORDER BY id;`,
  // 2.9.0: tenant members change only the APIs they own (see ApiOwners); until then every member changed every API of
  // the tenant. Existing APIs get the creator that is on record, if the account still has access to the tenant: in the
  // API's first version (2.8.0), or in the operation record made with it. A copy's record names the original, so it is
  // found by its time. APIs without a trace of their creator have no owner; administrators change them and name one.
  `CREATE TABLE api_owner (
    api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE,
    username TEXT NOT NULL REFERENCES admin(username) ON DELETE CASCADE,
    PRIMARY KEY (api_id, username)
  ) WITHOUT ROWID;
  CREATE INDEX api_owner_user ON api_owner (username);
  CREATE TRIGGER tenant_member_owner AFTER DELETE ON tenant_member BEGIN
    DELETE FROM api_owner WHERE username = OLD.username AND api_id IN (SELECT id FROM api WHERE tenant_id = OLD.tenant_id);
  END;
  INSERT INTO api_owner (api_id, username)
    SELECT c.id, u.username FROM (SELECT a.id, a.tenant_id, coalesce(
        (SELECT v.changed_by FROM api_version v WHERE v.api_id = a.id AND v.tenant_id = a.tenant_id AND v.action = 'CREATE' ORDER BY v.version LIMIT 1),
        (SELECT l.username FROM audit_log l INDEXED BY audit_log_at WHERE l.tenant_id = a.tenant_id AND l.ok = 1 AND l.action = '新建接口' AND l.target LIKE '接口 #' || a.id || '「%'
          AND l.at >= a.created_at AND l.at <= strftime('%Y-%m-%dT%H:%M:%fZ', a.created_at, '+60 seconds') ORDER BY l.at, l.id LIMIT 1),
        (SELECT l.username FROM audit_log l INDEXED BY audit_log_at WHERE l.tenant_id = a.tenant_id AND l.ok = 1 AND l.action = '复制接口'
          AND l.at >= a.created_at AND l.at <= strftime('%Y-%m-%dT%H:%M:%fZ', a.created_at, '+1 seconds') ORDER BY l.at, l.id LIMIT 1)) AS creator FROM api a) c
      JOIN admin u ON u.username = c.creator
      WHERE u.platform_admin = 1 OR EXISTS (SELECT 1 FROM tenant_member m WHERE m.tenant_id = c.tenant_id AND m.username = u.username);`,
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
  // 64 MiB instead of 2: a snapshot sync rewrites indexes of a database that holds a month of call logs.
  db.exec('PRAGMA cache_size = -65536')
  const { user_version: current } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  const latest = BASELINE_VERSION + MIGRATIONS.length
  const fail = (message: string) => {
    db.close()
    throw new Error(message)
  }
  if (current > latest) fail(`${file} has schema version ${current}, newer than this build supports (${latest}); run a newer DataBridge release`)
  if (current === 0 && db.prepare('SELECT 1 FROM sqlite_schema').get()) fail(`${file} is not a DataBridge database`)
  if (current > 0 && current < BASELINE_VERSION) {
    fail(`${file} has schema version ${current}, from a DataBridge release before 1.10.0; upgrade to 1.12.0 first, then to this release`)
  }
  if (current > 0 && current < latest) {
    try {
      backup(db, file, current)
    } catch (error) {
      fail(`could not back up ${file} before upgrading it, so it was left unchanged: ${(error as Error).message}`)
    }
  }
  if (current === 0) {
    transaction(db, () => {
      db.exec(BASELINE)
      db.exec(`PRAGMA user_version = ${BASELINE_VERSION}`)
    })
  }
  for (let version = Math.max(current, BASELINE_VERSION); version < latest; version++) {
    const migration = MIGRATIONS[version - BASELINE_VERSION]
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

/** Backups kept in DATA_DIR/backups, besides the newest one of each schema version; older ones are removed. */
const BACKUPS_KEPT = 5

/**
 * Copies the database before a schema upgrade: an upgraded database cannot be opened by the release it came from,
 * so this copy is the way back. VACUUM INTO writes a consistent, compact copy; a failure stops the upgrade.
 */
function backup(db: Db, file: string, version: number) {
  const directory = join(dirname(file), 'backups')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Milliseconds keep a quick restart after a failed upgrade from colliding with the previous copy.
  const stamp = new Date().toISOString().replaceAll(/[-:.]/g, '').replace('Z', '')
  const target = join(directory, `${basename(file, '.db')}-${stamp}-schema${version}.db`)
  db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`)
  console.log(`Schema version ${version} backed up to ${target} before upgrading`)
  // Named by time first, so name order is age order. A failing upgrade retried many times must not push out the only
  // copy an older release can open, so the newest backup of every schema version stays too.
  const backups = readdirSync(directory).filter(name => /^.+-\d{8}T\d{6,9}-schema\d+\.db$/.test(name)).sort()
  const newestPerVersion = new Map(backups.map(name => [name.match(/schema(\d+)\.db$/)![1], name]))
  const keep = new Set([...backups.slice(-BACKUPS_KEPT), ...newestPerVersion.values()])
  for (const name of backups.filter(name => !keep.has(name))) rmSync(join(directory, name), { force: true })
}

/** Runs fn atomically. SQLite calls are synchronous, so nothing else interleaves with it. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    // After some errors (a full disk) SQLite has rolled back already; the error to report is the first one.
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

/** Runs fn in a transaction that is always undone, to see what a change would do. */
export function rehearse<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    return fn()
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}

export const now = () => new Date().toISOString()
