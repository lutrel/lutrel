//! The store's SQLite databases, on disk through the app instead of in the webview: WebKit never exposes
//! `SharedArrayBuffer` on `tauri://`, so sqlocal could only keep them in memory. Mirrors `SqlDriver`
//! (packages/store/src/driver.ts); confinement and IPC encoding: apps/desktop/CLAUDE.md (Databases).

use std::collections::HashMap;
use std::fs::{self, DirBuilder, Permissions};
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::limits::Limit;
use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{config::DbConfig, params_from_iter, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{State, Webview};

const REGISTRY_DATABASE: &str = "lutrel-profiles";
const PROFILE_DATABASE_PREFIX: &str = "lutrel-";
pub const BLOB_TAG: &str = "$blob";
pub const BIGINT_TAG: &str = "$bigint";
/// Integers past this lose precision as a JS number, so they cross IPC as a decimal string.
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);
/// SQLite creates the -wal and -shm files with the database file's mode.
const FILE_MODE: u32 = 0o600;
const DIR_MODE: u32 = 0o700;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueryMethod {
    Run,
    All,
    Values,
    Get,
}

/// `rows`: every row for `all` / `values`, the first row or null for `get`, empty for `run`.
#[derive(Debug, PartialEq, Serialize)]
pub struct QueryResult {
    pub rows: Value,
}

/// Each page (webview label) has its own connections: the main window and the quick access panel each run their
/// own transactions, and a load of one rolls back only its own (SQLite's WAL and busy timeout order the two).
type Owned = (String, String);

pub struct Databases {
    dir: PathBuf,
    open: Mutex<HashMap<Owned, Connection>>,
}

/// The store's names only (`REGISTRY_DATABASE` and `profileDatabaseName` in packages/store/src/profiles.ts),
/// so a name can never be a path.
fn check_name(name: &str) -> Result<(), String> {
    let valid = name == REGISTRY_DATABASE
        || name
            .strip_prefix(PROFILE_DATABASE_PREFIX)
            .is_some_and(is_uuid);
    if valid {
        Ok(())
    } else {
        Err("invalid database name".into())
    }
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
        })
}

fn deny_attach(ctx: AuthContext<'_>) -> Authorization {
    match ctx.action {
        AuthAction::Attach { .. } | AuthAction::Detach { .. } => Authorization::Deny,
        _ => Authorization::Allow,
    }
}

fn sql_error(e: rusqlite::Error) -> String {
    e.to_string()
}

fn io_error(e: std::io::Error) -> String {
    e.to_string()
}

fn bind(value: &Value) -> Result<SqlValue, String> {
    Ok(match value {
        Value::Null => SqlValue::Null,
        Value::Bool(b) => SqlValue::Integer(i64::from(*b)),
        Value::Number(n) => match (n.as_i64(), n.as_f64()) {
            (Some(i), _) => SqlValue::Integer(i),
            (None, Some(f)) if !n.is_u64() => SqlValue::Real(f),
            _ => return Err("integer out of range".into()),
        },
        Value::String(s) => SqlValue::Text(s.clone()),
        Value::Object(tagged) if tagged.len() == 1 => match tagged.iter().next() {
            Some((tag, Value::String(blob))) if tag == BLOB_TAG => SqlValue::Blob(
                BASE64
                    .decode(blob)
                    .map_err(|_| "invalid base64 blob".to_string())?,
            ),
            Some((tag, Value::String(int))) if tag == BIGINT_TAG => SqlValue::Integer(
                int.parse()
                    .map_err(|_| "integer out of range".to_string())?,
            ),
            _ => return Err("unsupported parameter".into()),
        },
        _ => return Err("unsupported parameter".into()),
    })
}

fn tagged(tag: &str, value: String) -> Value {
    Value::Object(Map::from_iter([(tag.to_string(), Value::String(value))]))
}

fn column(value: ValueRef<'_>) -> Value {
    match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(i) if (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(&i) => json!(i),
        ValueRef::Integer(i) => tagged(BIGINT_TAG, i.to_string()),
        ValueRef::Real(f) => json!(f),
        ValueRef::Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        ValueRef::Blob(b) => tagged(BLOB_TAG, BASE64.encode(b)),
    }
}

fn execute(
    conn: &Connection,
    sql: &str,
    params: &[Value],
    method: QueryMethod,
) -> Result<QueryResult, String> {
    let params = params.iter().map(bind).collect::<Result<Vec<_>, _>>()?;
    let mut statement = conn.prepare(sql).map_err(sql_error)?;
    let width = statement.column_count();
    let mut rows = statement
        .query(params_from_iter(params))
        .map_err(sql_error)?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(sql_error)? {
        if method == QueryMethod::Run {
            continue;
        }
        let values = (0..width)
            .map(|i| row.get_ref(i).map(column))
            .collect::<Result<Vec<_>, _>>()
            .map_err(sql_error)?;
        if method == QueryMethod::Get {
            return Ok(QueryResult {
                rows: Value::Array(values),
            });
        }
        out.push(Value::Array(values));
    }
    Ok(QueryResult {
        rows: if method == QueryMethod::Get {
            Value::Null
        } else {
            Value::Array(out)
        },
    })
}

fn close_connection(conn: Connection) -> Result<(), String> {
    // Closing rolls back an open transaction too; the explicit one reports a failure.
    if !conn.is_autocommit() {
        conn.execute_batch("ROLLBACK").map_err(sql_error)?;
    }
    conn.close().map_err(|(_, e)| sql_error(e))
}

impl Databases {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            open: Mutex::new(HashMap::new()),
        }
    }

    fn connections(&self) -> MutexGuard<'_, HashMap<Owned, Connection>> {
        // A panic mid-query leaves the map itself intact.
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn path(&self, name: &str, suffix: &str) -> PathBuf {
        self.dir.join(format!("{name}.db{suffix}"))
    }

    fn connect(&self, name: &str) -> Result<Connection, String> {
        DirBuilder::new()
            .recursive(true)
            .mode(DIR_MODE)
            .create(&self.dir)
            .map_err(io_error)?;
        fs::set_permissions(&self.dir, Permissions::from_mode(DIR_MODE)).map_err(io_error)?;
        // NOFOLLOW refuses a symlink anywhere in the path, and macOS's /var and /tmp are ones.
        let path = fs::canonicalize(&self.dir)
            .map_err(io_error)?
            .join(format!("{name}.db"));
        // No SQLITE_OPEN_URI: the path is a file name, never "file:...?vfs=" options.
        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        let mut conn = Connection::open_with_flags(&path, flags).map_err(sql_error)?;
        fs::set_permissions(&path, Permissions::from_mode(FILE_MODE)).map_err(io_error)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
            .map_err(sql_error)?;
        // VACUUM INTO attaches its target internally: no attached database at all closes that path too.
        conn.set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)
            .map_err(sql_error)?;
        conn.authorizer(Some(deny_attach)).map_err(sql_error)?;
        conn.busy_timeout(BUSY_TIMEOUT).map_err(sql_error)?;
        let mode: String = conn
            .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
            .map_err(sql_error)?;
        if !mode.eq_ignore_ascii_case("wal") {
            return Err(format!("journal mode {mode}, not WAL"));
        }
        conn.pragma_update(None, "synchronous", "FULL")
            .map_err(sql_error)?;
        Ok(conn)
    }

    /// Opens (creating it if needed) the database on its first query.
    pub fn query(
        &self,
        owner: &str,
        name: &str,
        sql: &str,
        params: &[Value],
        method: QueryMethod,
    ) -> Result<QueryResult, String> {
        check_name(name)?;
        let key = (owner.to_string(), name.to_string());
        let mut open = self.connections();
        if !open.contains_key(&key) {
            let conn = self.connect(name)?;
            open.insert(key.clone(), conn);
        }
        execute(&open[&key], sql, params, method)
    }

    /// Never opens or creates anything.
    pub fn exists(&self, name: &str) -> Result<bool, String> {
        check_name(name)?;
        if self.connections().keys().any(|(_, open)| open == name) {
            return Ok(true);
        }
        match fs::symlink_metadata(self.path(name, "")) {
            Ok(meta) => Ok(meta.is_file()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(io_error(e)),
        }
    }

    pub fn close(&self, owner: &str, name: &str) -> Result<(), String> {
        check_name(name)?;
        match self
            .connections()
            .remove(&(owner.to_string(), name.to_string()))
        {
            Some(conn) => close_connection(conn),
            None => Ok(()),
        }
    }

    /// Closes every page's connection to it first.
    pub fn delete(&self, name: &str) -> Result<(), String> {
        check_name(name)?;
        let mut open = self.connections();
        let owners: Vec<Owned> = open.keys().filter(|(_, n)| n == name).cloned().collect();
        for key in owners {
            if let Some(conn) = open.remove(&key) {
                close_connection(conn)?;
            }
        }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            match fs::remove_file(self.path(name, suffix)) {
                Err(e) if e.kind() != ErrorKind::NotFound => return Err(io_error(e)),
                _ => {}
            }
        }
        Ok(())
    }

    /// Every lock reloads the page and the quick access panel's window goes on close: a transaction the old
    /// page left open must not carry over. Another page's connections stay.
    pub fn reset(&self, owner: &str) {
        let mut open = self.connections();
        let owned: Vec<Owned> = open.keys().filter(|(o, _)| o == owner).cloned().collect();
        for key in owned {
            if let Some(conn) = open.remove(&key) {
                if let Err(e) = close_connection(conn) {
                    eprintln!("closing database {} failed: {e}", key.1);
                }
            }
        }
    }
}

#[tauri::command(async)]
pub fn db_query(
    webview: Webview,
    databases: State<'_, Databases>,
    name: String,
    sql: String,
    params: Vec<Value>,
    method: QueryMethod,
) -> Result<QueryResult, String> {
    databases.query(webview.label(), &name, &sql, &params, method)
}

#[tauri::command(async)]
pub fn db_exists(databases: State<'_, Databases>, name: String) -> Result<bool, String> {
    databases.exists(&name)
}

#[tauri::command(async)]
pub fn db_close(
    webview: Webview,
    databases: State<'_, Databases>,
    name: String,
) -> Result<(), String> {
    databases.close(webview.label(), &name)
}

#[tauri::command(async)]
pub fn db_delete(databases: State<'_, Databases>, name: String) -> Result<(), String> {
    databases.delete(&name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    const DB: &str = "lutrel-0b7c9a52-3f1e-4c8d-9a6b-2e5f7d1c4a90";
    const MAIN: &str = "main";
    const PANEL: &str = "quick-access";

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "lutrel-databases-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn setup() -> (TempDir, Databases) {
        let tmp = TempDir::new();
        let databases = Databases::new(tmp.0.join("databases"));
        (tmp, databases)
    }

    fn run(databases: &Databases, sql: &str, params: &[Value]) -> Value {
        databases
            .query(MAIN, DB, sql, params, QueryMethod::Run)
            .unwrap()
            .rows
    }

    fn all(databases: &Databases, sql: &str) -> Value {
        databases
            .query(MAIN, DB, sql, &[], QueryMethod::All)
            .unwrap()
            .rows
    }

    fn with_table() -> (TempDir, Databases) {
        let (tmp, databases) = setup();
        run(
            &databases,
            "CREATE TABLE t (id INTEGER, label TEXT, data BLOB)",
            &[],
        );
        (tmp, databases)
    }

    #[test]
    fn every_method_returns_its_shape() {
        let (_tmp, databases) = with_table();
        assert_eq!(
            run(
                &databases,
                "INSERT INTO t VALUES (?, ?, NULL), (?, ?, NULL)",
                &[json!(1), json!("a"), json!(2), json!("b")]
            ),
            json!([])
        );
        let sql = "SELECT id, label, data FROM t ORDER BY id";
        let rows = json!([[1, "a", null], [2, "b", null]]);
        assert_eq!(
            databases
                .query(MAIN, DB, sql, &[], QueryMethod::All)
                .unwrap()
                .rows,
            rows
        );
        assert_eq!(
            databases
                .query(MAIN, DB, sql, &[], QueryMethod::Values)
                .unwrap()
                .rows,
            rows
        );
        assert_eq!(
            databases
                .query(MAIN, DB, sql, &[], QueryMethod::Get)
                .unwrap()
                .rows,
            json!([1, "a", null])
        );
        assert_eq!(
            databases
                .query(
                    MAIN,
                    DB,
                    "SELECT id FROM t WHERE id = 3",
                    &[],
                    QueryMethod::Get
                )
                .unwrap()
                .rows,
            Value::Null
        );
        assert_eq!(run(&databases, "SELECT id FROM t", &[]), json!([]));
    }

    #[test]
    fn same_named_columns_stay_positional() {
        let (_tmp, databases) = with_table();
        assert_eq!(all(&databases, "SELECT 1 AS id, 2 AS id"), json!([[1, 2]]));
    }

    #[test]
    fn the_query_method_comes_from_its_ipc_name() {
        for (name, method) in [
            ("run", QueryMethod::Run),
            ("all", QueryMethod::All),
            ("values", QueryMethod::Values),
            ("get", QueryMethod::Get),
        ] {
            assert_eq!(
                serde_json::from_value::<QueryMethod>(json!(name)).unwrap(),
                method
            );
        }
        assert!(serde_json::from_value::<QueryMethod>(json!("exec")).is_err());
        assert_eq!(
            serde_json::to_value(QueryResult { rows: Value::Null }).unwrap(),
            json!({ "rows": null })
        );
    }

    #[test]
    fn blobs_round_trip_as_tagged_base64() {
        let (_tmp, databases) = with_table();
        let bytes: Vec<u8> = (0..=255).collect();
        let blob = json!({ BLOB_TAG: BASE64.encode(&bytes) });
        run(
            &databases,
            "INSERT INTO t (data) VALUES (?)",
            &[blob.clone()],
        );
        assert_eq!(
            all(&databases, "SELECT data, typeof(data) FROM t"),
            json!([[blob, "blob"]])
        );
        assert_eq!(
            all(&databases, "SELECT x'00ff'"),
            json!([[{ BLOB_TAG: "AP8=" }]])
        );
    }

    #[test]
    fn integers_outside_the_safe_range_round_trip_as_tagged_strings() {
        let (_tmp, databases) = with_table();
        let safe = MAX_SAFE_INTEGER;
        run(
            &databases,
            "INSERT INTO t (id) VALUES (?), (?), (?), (?), (?)",
            &[
                json!(safe),
                json!(-safe),
                json!({ BIGINT_TAG: (safe + 1).to_string() }),
                json!({ BIGINT_TAG: i64::MIN.to_string() }),
                json!({ BIGINT_TAG: "7" }),
            ],
        );
        assert_eq!(
            all(&databases, "SELECT id, typeof(id) FROM t ORDER BY rowid"),
            json!([
                [safe, "integer"],
                [-safe, "integer"],
                [{ BIGINT_TAG: (safe + 1).to_string() }, "integer"],
                [{ BIGINT_TAG: i64::MIN.to_string() }, "integer"],
                [7, "integer"]
            ])
        );
    }

    #[test]
    fn other_values_bind_as_their_sqlite_types() {
        let (_tmp, databases) = with_table();
        assert_eq!(
            all(&databases, "SELECT 1.5, 'x', NULL, typeof(1.5)"),
            json!([[1.5, "x", null, "real"]])
        );
        let rows = databases
            .query(
                MAIN,
                DB,
                "SELECT ?, ?, ?, ?",
                &[json!(true), json!(2.5), json!(null), json!("s")],
                QueryMethod::Get,
            )
            .unwrap()
            .rows;
        assert_eq!(rows, json!([1, 2.5, null, "s"]));
    }

    #[test]
    fn malformed_parameters_are_refused() {
        let (_tmp, databases) = with_table();
        for param in [
            json!([1]),
            json!({ "other": "x" }),
            json!({ BLOB_TAG: "not base64!" }),
            json!({ BIGINT_TAG: "99999999999999999999" }),
            json!(u64::MAX),
        ] {
            let result = databases.query(MAIN, DB, "SELECT ?", &[param.clone()], QueryMethod::Get);
            assert!(result.is_err(), "{param}");
        }
    }

    #[test]
    fn a_committed_transaction_persists() {
        let (_tmp, databases) = with_table();
        run(&databases, "BEGIN", &[]);
        run(&databases, "INSERT INTO t (id) VALUES (1)", &[]);
        run(&databases, "COMMIT", &[]);
        databases.close(MAIN, DB).unwrap();
        assert_eq!(all(&databases, "SELECT id FROM t"), json!([[1]]));
    }

    #[test]
    fn a_rolled_back_transaction_leaves_nothing() {
        let (_tmp, databases) = with_table();
        run(&databases, "BEGIN", &[]);
        run(&databases, "INSERT INTO t (id) VALUES (1)", &[]);
        run(&databases, "ROLLBACK", &[]);
        assert_eq!(all(&databases, "SELECT id FROM t"), json!([]));
    }

    #[test]
    fn reset_rolls_back_an_open_transaction_and_closes_every_connection() {
        let (_tmp, databases) = with_table();
        run(&databases, "INSERT INTO t (id) VALUES (1)", &[]);
        run(&databases, "BEGIN", &[]);
        run(&databases, "INSERT INTO t (id) VALUES (2)", &[]);
        databases
            .query(MAIN, REGISTRY_DATABASE, "SELECT 1", &[], QueryMethod::Get)
            .unwrap();
        databases.reset(MAIN);
        assert!(databases.connections().is_empty());
        assert_eq!(all(&databases, "SELECT id FROM t"), json!([[1]]));
        // A fresh connection, not one still inside the old transaction.
        run(&databases, "BEGIN", &[]);
        run(&databases, "COMMIT", &[]);
    }

    #[test]
    fn a_pages_reset_leaves_the_other_pages_transaction_open() {
        let (_tmp, databases) = with_table();
        databases
            .query(PANEL, DB, "SELECT id FROM t", &[], QueryMethod::All)
            .unwrap();
        run(&databases, "BEGIN", &[]);
        run(&databases, "INSERT INTO t (id) VALUES (1)", &[]);
        databases.reset(PANEL);
        run(&databases, "COMMIT", &[]);
        assert_eq!(all(&databases, "SELECT id FROM t"), json!([[1]]));
        // The panel reads what the main page committed, on a connection of its own.
        assert_eq!(
            databases
                .query(PANEL, DB, "SELECT id FROM t", &[], QueryMethod::All)
                .unwrap()
                .rows,
            json!([[1]])
        );
        assert_eq!(databases.connections().len(), 2);
        databases.close(PANEL, DB).unwrap();
        assert!(databases.exists(DB).unwrap());
    }

    #[test]
    fn delete_closes_every_pages_connection() {
        let (_tmp, databases) = with_table();
        databases
            .query(PANEL, DB, "SELECT 1", &[], QueryMethod::Get)
            .unwrap();
        databases.delete(DB).unwrap();
        assert!(databases.connections().is_empty());
        assert!(!databases.exists(DB).unwrap());
    }

    #[test]
    fn exists_never_creates_the_file() {
        let (tmp, databases) = setup();
        assert!(!databases.exists(DB).unwrap());
        assert!(!tmp.0.join("databases").exists());
        run(&databases, "CREATE TABLE t (id INTEGER)", &[]);
        assert!(databases.exists(DB).unwrap());
        databases.close(MAIN, DB).unwrap();
        assert!(databases.exists(DB).unwrap());
        assert!(!databases.exists(REGISTRY_DATABASE).unwrap());
        assert!(!databases.path(REGISTRY_DATABASE, "").exists());
    }

    #[test]
    fn files_are_private_wal_and_durable() {
        let (tmp, databases) = with_table();
        let mode = |path: PathBuf| fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(tmp.0.join("databases")), DIR_MODE);
        assert_eq!(mode(databases.path(DB, "")), FILE_MODE);
        assert_eq!(mode(databases.path(DB, "-wal")), FILE_MODE);
        assert_eq!(all(&databases, "PRAGMA journal_mode"), json!([["wal"]]));
        // FULL is 2.
        assert_eq!(all(&databases, "PRAGMA synchronous"), json!([[2]]));
        assert_eq!(all(&databases, "PRAGMA busy_timeout"), json!([[5000]]));
    }

    #[test]
    fn delete_removes_the_database_and_its_side_files() {
        let (_tmp, databases) = with_table();
        run(&databases, "INSERT INTO t (id) VALUES (1)", &[]);
        assert!(databases.path(DB, "-wal").exists());
        databases.delete(DB).unwrap();
        for suffix in ["", "-wal", "-shm"] {
            assert!(!databases.path(DB, suffix).exists(), "{suffix}");
        }
        assert!(!databases.exists(DB).unwrap());
        assert_eq!(
            all(&databases, "SELECT count(*) FROM sqlite_schema"),
            json!([[0]])
        );
        databases.delete(DB).unwrap();
        databases.delete(REGISTRY_DATABASE).unwrap();
    }

    #[test]
    fn rejects_names_that_are_not_the_stores() {
        let (tmp, databases) = setup();
        let upper = DB
            .to_uppercase()
            .replace("LUTREL-", PROFILE_DATABASE_PREFIX);
        for name in [
            "",
            "../x",
            "/tmp/x",
            "lutrel-",
            "lutrel-../../x",
            "lutrel-profiles.db",
            "x",
            ":memory:",
            upper.as_str(),
            "lutrel-0b7c9a52-3f1e-4c8d-9a6b-2e5f7d1c4a9",
            "lutrel-0b7c9a52/3f1e-4c8d-9a6b-2e5f7d1c4a90",
        ] {
            assert!(
                databases
                    .query(MAIN, name, "SELECT 1", &[], QueryMethod::Get)
                    .is_err(),
                "{name:?}"
            );
            assert!(databases.exists(name).is_err(), "{name:?}");
            assert!(databases.close(MAIN, name).is_err(), "{name:?}");
            assert!(databases.delete(name).is_err(), "{name:?}");
        }
        assert!(!tmp.0.join("databases").exists());
        assert!(fs::read_dir(&tmp.0).unwrap().next().is_none());
    }

    #[test]
    fn attach_detach_and_vacuum_into_are_refused() {
        let (tmp, databases) = with_table();
        let outside = tmp.0.join("outside.db");
        let outside_sql = outside.to_str().unwrap().replace('\'', "''");
        for sql in [
            format!("ATTACH DATABASE '{outside_sql}' AS other"),
            "ATTACH DATABASE ':memory:' AS other".to_string(),
            "DETACH DATABASE other".to_string(),
            format!("VACUUM INTO '{outside_sql}'"),
        ] {
            assert!(
                databases
                    .query(MAIN, DB, &sql, &[], QueryMethod::Run)
                    .is_err(),
                "{sql}"
            );
        }
        assert!(!outside.exists());
    }

    #[test]
    fn extension_loading_is_off_and_the_schema_defensive() {
        let (_tmp, databases) = with_table();
        assert!(databases
            .query(
                MAIN,
                DB,
                "SELECT load_extension('/tmp/x')",
                &[],
                QueryMethod::Get
            )
            .is_err());
        run(&databases, "PRAGMA writable_schema = ON", &[]);
        assert!(databases
            .query(MAIN, DB, "DELETE FROM sqlite_schema", &[], QueryMethod::Run)
            .is_err());
    }

    #[test]
    fn a_symlinked_database_file_is_not_followed() {
        let (tmp, databases) = setup();
        let target = tmp.0.join("elsewhere.db");
        fs::create_dir_all(tmp.0.join("databases")).unwrap();
        std::os::unix::fs::symlink(&target, databases.path(DB, "")).unwrap();
        assert!(databases
            .query(MAIN, DB, "CREATE TABLE t (id)", &[], QueryMethod::Run)
            .is_err());
        assert!(!target.exists());
    }
}
