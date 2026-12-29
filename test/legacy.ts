import type { DatabaseSync } from 'node:sqlite'

/** Undoes the migration of 2.9.0, leaving the 2.8.0 schema (version 31); user_version is left to the caller. */
export function undoV29(db: DatabaseSync) {
  db.exec('DROP TRIGGER tenant_member_owner; DROP TABLE api_owner')
}

/** Undoes the migration of 2.8.0 and later, leaving the 2.6.0 schema (version 30); user_version is left to the caller. */
export function undoV28(db: DatabaseSync) {
  undoV29(db)
  db.exec(`
    DROP TABLE api_version;
    ALTER TABLE audit_log DROP COLUMN staff_no;
    ALTER TABLE audit_log DROP COLUMN channel;
    DROP TABLE agent_setting;
    DROP INDEX admin_staff_no; ALTER TABLE admin DROP COLUMN staff_no;
  `)
}

/**
 * Undoes migration 30 of 2.6.0 (rule set versions) and later ones, leaving schema 29: shared rule sets as the first 2.6.0 build had
 * them; user_version is left to the caller.
 */
export function undoRuleSetVersions(db: DatabaseSync) {
  undoV28(db)
  db.exec('DROP TABLE access_rule_set_version')
}

/** Undoes the migrations of 2.6.0, leaving the 2.5.0 schema (version 28); user_version is left to the caller. */
export function undoV26(db: DatabaseSync) {
  undoRuleSetVersions(db)
  db.exec('DROP TABLE access_rule_set')
}

/** Undoes the migrations of 2.5.0 and later, leaving the 2.4.1 schema (version 26); user_version is left to the caller. */
export function undoV25(db: DatabaseSync) {
  undoV26(db)
  db.exec(`
    ALTER TABLE request_log DROP COLUMN test_by;
    ALTER TABLE log_setting DROP COLUMN sql_days;
  `)
}

/** Undoes the migrations of 2.4.0 (22 onwards) and later, leaving the 2.3.1 schema (version 21); user_version is left to the caller. */
export function undoV24(db: DatabaseSync) {
  undoV25(db)
  db.exec(`
    DROP TABLE db_backup;
    ALTER TABLE api DROP COLUMN coalesce_requests;
    DROP TABLE background_job;
    DROP TABLE log_setting;
    ALTER TABLE request_log DROP COLUMN api_name;
    ALTER TABLE request_log DROP COLUMN request_expired;
    ALTER TABLE request_log DROP COLUMN auth_expired;
    DROP TABLE api_removal;
    CREATE TABLE api_row_filter_v23 (
      api_id INTEGER NOT NULL REFERENCES api(id) ON DELETE CASCADE, generation INTEGER NOT NULL, name TEXT NOT NULL,
      value TEXT NOT NULL, row_key TEXT NOT NULL, PRIMARY KEY (api_id, generation, name, value, row_key)
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO api_row_filter_v23 SELECT api_id, generation, name, value, row_key FROM api_row_filter;
    DROP TABLE api_row_filter; ALTER TABLE api_row_filter_v23 RENAME TO api_row_filter;
    UPDATE api SET row_filters = (SELECT json_group_array(json_array(i.name, i.type)) FROM api_row_index i
      WHERE i.api_id = api.id AND i.generation = api.row_generation AND i.status = 'READY')
      WHERE EXISTS (SELECT 1 FROM api_row_index i WHERE i.api_id = api.id AND i.generation = api.row_generation);
    DROP TABLE api_row_index;
    ALTER TABLE sync_log DROP COLUMN stats;
  `)
}

/**
 * Turns a current database back into the v1.10.0 schema (version 13), undoing migrations 14 to 21 and later and keeping the default tenant's data.
 * Upgrade tests call it before removing the artifacts of earlier migrations and lowering user_version.
 */
export function undoTenants(db: DatabaseSync) {
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    undoV24(db)
    db.exec(`
      DROP TABLE user_tour;
      DROP TABLE api_sequence; ALTER TABLE api DROP COLUMN row_key_fields;
      ALTER TABLE api DROP COLUMN search_path; ALTER TABLE tenant DROP COLUMN max_concurrent_sql;
      DROP TABLE sql_setting; DROP TABLE sql_database_limit;
      ALTER TABLE api ADD COLUMN external_auth TEXT;
      DROP TRIGGER tenant_directory; DROP TRIGGER staff_directory_unshare; DROP TRIGGER staff_directory_delete;
      DROP TRIGGER connection_unshare;
      DROP TRIGGER api_tenant_insert; DROP TRIGGER api_tenant_update; DROP TRIGGER api_key_tenant_insert;
      DROP TRIGGER api_project_tenant; DROP TRIGGER api_key_access_tenant; DROP TRIGGER api_key_tenant_fixed;
      DROP TRIGGER datasource_tenant_fixed; DROP TRIGGER connection_tenant_fixed; DROP TRIGGER project_tenant_fixed;
      DROP INDEX api_tenant; ALTER TABLE api DROP COLUMN tenant_id;
      DROP INDEX api_key_tenant; ALTER TABLE api_key DROP COLUMN tenant_id;
      DROP INDEX directory_sync_tenant; ALTER TABLE directory_sync DROP COLUMN tenant_id;
      DROP INDEX request_log_tenant; ALTER TABLE request_log DROP COLUMN tenant_id;
      DROP INDEX audit_log_tenant; ALTER TABLE audit_log DROP COLUMN tenant_id;

      CREATE TABLE datasource_v13 (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, port INTEGER NOT NULL, database TEXT NOT NULL,
        username TEXT NOT NULL, password TEXT NOT NULL, ssl TEXT NOT NULL, enabled INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO datasource_v13 SELECT id, name, host, port, database, username, password, ssl, enabled, version, created_at, updated_at FROM datasource;
      DROP TABLE datasource; ALTER TABLE datasource_v13 RENAME TO datasource;

      CREATE TABLE connection_v13 (
        id INTEGER PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL UNIQUE, config TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO connection_v13 SELECT id, kind, name, config, version, created_at, updated_at FROM connection;
      DROP TABLE connection; ALTER TABLE connection_v13 RENAME TO connection;

      CREATE TABLE project_v13 (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE, description TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      INSERT INTO project_v13 SELECT id, name, description, version, created_at, updated_at FROM project;
      DELETE FROM sqlite_sequence WHERE name = 'project_v13';
      INSERT INTO sqlite_sequence (name, seq) SELECT 'project_v13', seq FROM sqlite_sequence WHERE name = 'project';
      DROP TABLE project; ALTER TABLE project_v13 RENAME TO project;

      CREATE TABLE staff_directory_v13 (
        id INTEGER PRIMARY KEY CHECK (id = 1), config TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, snapshot_version INTEGER NOT NULL DEFAULT 0, synced_at TEXT
      );
      INSERT INTO staff_directory_v13 SELECT 1, config, version, snapshot_version, synced_at FROM staff_directory WHERE tenant_id = 1;
      DROP TABLE staff_directory; ALTER TABLE staff_directory_v13 RENAME TO staff_directory;

      CREATE TABLE staff_member_v13 (staff_no TEXT PRIMARY KEY, data TEXT NOT NULL);
      INSERT INTO staff_member_v13 SELECT staff_no, data FROM staff_member WHERE tenant_id = 1;
      DROP TABLE staff_member; ALTER TABLE staff_member_v13 RENAME TO staff_member;

      DROP TABLE tenant_member; ALTER TABLE admin DROP COLUMN platform_admin; DROP TABLE tenant;
      PRAGMA user_version = 13;`)
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }
}
