use std::{future::Future, sync::Arc, time::Duration};

use fred::{
    clients::Client,
    prelude::ClientLike,
    types::{
        config::{Config, ConnectionConfig, PerformanceConfig},
        ClusterHash, CustomCommand, Value as RedisValue,
    },
};
use ou_config::EnvSource;
use ou_database_agent::statements::{
    strip_sql_comments_and_literals_for_dialect, SqlReadOnlyDialect,
};
use ou_db_ch::{ClickHouseClient, ClickHouseConfig};
use ou_domain_platform::live_data_source::validate_read_only_sql_for_dialect;
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{
    postgres::PgConnectOptions, types::Json, AssertSqlSafe, Column, Connection, Executor,
    PgConnection, SqlSafeStr, Statement, TypeInfo,
};
use tokio::sync::Semaphore;

use super::{
    diagnostics::{truncate_cell, MAX_CELL_LENGTH, MAX_ROWS},
    Error,
};

const MAX_COLUMNS: usize = 40;
const MAX_SQL_LENGTH: usize = 16_384;
const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);
const STATEMENT_TIMEOUT: Duration = Duration::from_secs(3);
const QUERY_TIMEOUT: Duration = Duration::from_secs(4);
const FETCH_ROWS: usize = MAX_ROWS + 1;

struct ConsoleEngine {
    url: Option<String>,
    permit: Arc<Semaphore>,
}

impl ConsoleEngine {
    fn new(env: &EnvSource, key: &str) -> Self {
        Self {
            url: env.get_non_empty(key),
            permit: Arc::new(Semaphore::new(1)),
        }
    }

    fn url(&self, label: &str) -> Result<String, Error> {
        self.url.clone().ok_or_else(|| {
            Error::not_found(format!("Independent {label} query access is disabled."))
        })
    }

    async fn run<F>(&self, label: &'static str, work: F) -> Result<Value, Error>
    where
        F: Future<Output = Result<Value, Error>> + Send + 'static,
    {
        let permit = Arc::clone(&self.permit).try_acquire_owned().map_err(|_| {
            Error::bad_data(format!(
                "A {label} query is already running. Retry shortly."
            ))
        })?;
        // Let the query finish or time out and close its connection after a client disconnect.
        ou_runtime::requests::spawn(async move {
            let _permit = permit;
            work.await
        })
        .await
        .map_err(|_| query_failure(label))?
    }
}

pub(super) struct Console {
    postgres: ConsoleEngine,
    clickhouse: ConsoleEngine,
    valkey: ConsoleEngine,
}

impl Console {
    pub(super) fn from_env(env: &EnvSource) -> Self {
        Self {
            postgres: ConsoleEngine::new(env, "ONEUPTIME_COMMUNITY_POSTGRES_QUERY_URL"),
            clickhouse: ConsoleEngine::new(env, "ONEUPTIME_COMMUNITY_CLICKHOUSE_QUERY_URL"),
            valkey: ConsoleEngine::new(env, "ONEUPTIME_COMMUNITY_VALKEY_QUERY_URL"),
        }
    }

    pub(super) async fn run(&self, body: &Value) -> Result<Value, Error> {
        match body["engine"].as_str() {
            Some("postgres") => {
                let url = self.postgres.url("PostgreSQL")?;
                let sql = select(&body["statement"], SqlReadOnlyDialect::Postgres)?.to_owned();
                self.postgres
                    .run("PostgreSQL", async move { postgres(&url, &sql).await })
                    .await
            }
            Some("clickhouse") => {
                let url = self.clickhouse.url("ClickHouse")?;
                let sql = select(&body["statement"], SqlReadOnlyDialect::ClickHouse)?.to_owned();
                self.clickhouse
                    .run("ClickHouse", async move { clickhouse(&url, &sql).await })
                    .await
            }
            Some("valkey") => {
                let url = self.valkey.url("Valkey")?;
                let (name, key) = valkey_command(&body["command"])?;
                let key = key.map(str::to_owned);
                self.valkey
                    .run(
                        "Valkey",
                        async move { valkey(&url, name, key.as_deref()).await },
                    )
                    .await
            }
            _ => Err(Error::bad_data("Choose PostgreSQL, ClickHouse or Valkey.")),
        }
    }
}

fn select(value: &Value, dialect: SqlReadOnlyDialect) -> Result<&str, Error> {
    let source = value
        .as_str()
        .filter(|value| value.encode_utf16().count() <= MAX_SQL_LENGTH)
        .ok_or_else(|| Error::bad_data("Provide a SELECT statement."))?;
    let sql = source.trim();
    let sql = sql.strip_suffix(';').unwrap_or(sql);
    let refuse = || Error::bad_data("Provide one SELECT statement.");
    let head = sql
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .unwrap_or_default();
    if !head.eq_ignore_ascii_case("select") || sql.contains([';', '\0']) {
        return Err(refuse());
    }
    let head = validate_read_only_sql_for_dialect(sql, dialect).map_err(|_| refuse())?;
    if head != "SELECT" {
        return Err(refuse());
    }
    if dialect == SqlReadOnlyDialect::ClickHouse {
        let visible =
            strip_sql_comments_and_literals_for_dialect(sql, dialect).map_err(|_| refuse())?;
        if visible
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| {
                word.eq_ignore_ascii_case("SETTINGS") || word.eq_ignore_ascii_case("FORMAT")
            })
        {
            return Err(refuse());
        }
    }
    Ok(sql)
}

fn query_failure(label: &str) -> Error {
    Error::bad_data(format!("{label} could not complete the read-only query."))
}

async fn postgres(url: &str, sql: &str) -> Result<Value, Error> {
    let fail = || query_failure("PostgreSQL");
    let options = url
        .parse::<PgConnectOptions>()
        .map_err(|_| fail())?
        .application_name("galenius-community-query")
        .options([
            ("statement_timeout", "3000"),
            ("lock_timeout", "1000"),
            ("standard_conforming_strings", "on"),
        ]);
    let mut conn = tokio::time::timeout(CONNECT_TIMEOUT, PgConnection::connect_with(&options))
        .await
        .map_err(|_| fail())?
        .map_err(|_| fail())?;
    let result = tokio::time::timeout(QUERY_TIMEOUT, postgres_read(&mut conn, sql))
        .await
        .map_err(|_| fail());
    // Drop the socket on a timed out statement, rather than awaiting a queued protocol message.
    drop(conn);
    result?
}

async fn postgres_read(conn: &mut PgConnection, sql: &str) -> Result<Value, Error> {
    let fail = |_: sqlx::Error| query_failure("PostgreSQL");
    let mut tx = conn.begin().await.map_err(fail)?;
    sqlx::query("SET TRANSACTION READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(fail)?;
    let readonly: bool = sqlx::query_scalar(
        "SELECT session_user = current_user \
         AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls) \
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles other WHERE other.oid <> r.oid AND pg_catalog.pg_has_role(r.oid, other.oid, 'MEMBER')) \
         AND pg_catalog.current_setting('default_transaction_read_only') = 'on' \
         AND pg_catalog.current_setting('transaction_read_only') = 'on' \
         FROM pg_catalog.pg_roles r WHERE r.rolname = current_user",
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(fail)?;
    if !readonly {
        return Err(Error::bad_data(
            "Configure an isolated read-only PostgreSQL login for the query console.",
        ));
    }

    // Describe the bounded SELECT with the extended query protocol. Number the
    // projected columns to preserve the names and positions of duplicate aliases.
    let limited = format!("SELECT * FROM ({sql}\n) AS result LIMIT {FETCH_ROWS}");
    let description = tx
        .prepare(AssertSqlSafe(limited.as_str()).into_sql_str())
        .await
        .map_err(fail)?;
    let columns = description.columns();
    let names = columns
        .iter()
        .map(|column| column.name().to_owned())
        .collect();
    let aliases: Vec<_> = (0..columns.len().min(MAX_COLUMNS))
        .map(|column| format!("column_{column}"))
        .collect();
    let projected = columns
        .iter()
        .zip(&aliases)
        .map(|(column, alias)| postgres_cell(column.type_info().name(), alias))
        .collect::<Vec<_>>()
        .join(", ");
    let from = if aliases.is_empty() {
        "result".to_owned()
    } else {
        format!("result({})", aliases.join(", "))
    };
    let statement =
        format!("SELECT pg_catalog.jsonb_build_array({projected}) FROM ({limited}) AS {from}");
    let rows = sqlx::query_scalar::<_, Json<Vec<Value>>>(AssertSqlSafe(statement))
        .fetch_all(&mut *tx)
        .await
        .map_err(fail)?;
    tx.rollback().await.map_err(fail)?;
    Ok(bounded_result(
        names,
        rows.into_iter().map(|row| row.0).collect(),
    ))
}

fn postgres_cell(type_name: &str, column: &str) -> String {
    // Match pg's string representation of integers and decimals that a
    // JavaScript number could round. Bound text and structured values at source.
    if matches!(type_name, "INT8" | "NUMERIC") {
        return format!("pg_catalog.left({column}::text, {MAX_CELL_LENGTH})");
    }
    let value = format!("pg_catalog.to_jsonb({column})");
    format!(
        "CASE pg_catalog.jsonb_typeof({value}) \
         WHEN 'string' THEN pg_catalog.to_jsonb(pg_catalog.left({value} #>> '{{}}', {MAX_CELL_LENGTH})) \
         WHEN 'array' THEN pg_catalog.to_jsonb(pg_catalog.left({value}::text, {MAX_CELL_LENGTH})) \
         WHEN 'object' THEN pg_catalog.to_jsonb(pg_catalog.left({value}::text, {MAX_CELL_LENGTH})) \
         ELSE {value} END"
    )
}

async fn clickhouse(url: &str, sql: &str) -> Result<Value, Error> {
    let fail = || query_failure("ClickHouse");
    let client =
        ClickHouseClient::new(clickhouse_config(url).ok_or_else(fail)?).map_err(|_| fail())?;
    let rows = client
        .query_json_rows::<ReadOnlySetting>(
            "SELECT value FROM system.settings WHERE name = 'readonly'",
        )
        .await
        .map_err(|_| fail())?;
    // Check what the profile supplies on a plain query before sending any HTTP
    // setting that could make a writable profile look read-only.
    if rows.first().is_none_or(|setting| setting.value != "1") {
        return Err(Error::bad_data(
            "Configure a ClickHouse login with a read-only settings profile.",
        ));
    }
    let result = client
        .execute_with_settings(
            &format!("SELECT * FROM ({sql}\n) AS result LIMIT {FETCH_ROWS} FORMAT JSONCompact"),
            &[
                ("readonly", "1"),
                ("max_execution_time", "3"),
                ("max_result_bytes", "32000000"),
                ("result_overflow_mode", "throw"),
            ],
        )
        .await
        .map_err(|_| fail())?;
    let result: CompactResult = serde_json::from_str(&result).map_err(|_| fail())?;
    let columns = result
        .meta
        .ok_or_else(|| Error::bad_data("ClickHouse returned no result columns."))?
        .into_iter()
        .map(|column| column.name)
        .collect();
    Ok(bounded_result(columns, result.data))
}

fn clickhouse_config(url: &str) -> Option<ClickHouseConfig> {
    let mut url = reqwest::Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !url.has_host() || url.fragment().is_some() {
        return None;
    }
    let mut database = percent_encoding::percent_decode_str(url.path().trim_matches('/'))
        .decode_utf8()
        .ok()?
        .into_owned();
    for (key, value) in url.query_pairs() {
        if key != "database" || !database.is_empty() {
            return None;
        }
        database = value.into_owned();
    }
    if database.is_empty() {
        database = "default".to_owned();
    }
    // ClickHouseClient puts this name directly in its URL. Keep the name separate
    // from connection options and settings on both requests.
    ou_db_ch::bare_identifier(&database).ok()?;
    url.set_path("");
    url.set_query(None);
    let mut config = ClickHouseConfig::new(url.as_str());
    config.database = database;
    config.request_timeout = QUERY_TIMEOUT;
    Some(config)
}

#[derive(Deserialize)]
struct ReadOnlySetting {
    value: String,
}

#[derive(Deserialize)]
struct CompactResult {
    meta: Option<Vec<CompactColumn>>,
    data: Vec<Vec<Value>>,
}

#[derive(Deserialize)]
struct CompactColumn {
    name: String,
}

fn valkey_command(value: &Value) -> Result<(&'static str, Option<&str>), Error> {
    const SERVER: [&str; 3] = ["PING", "DBSIZE", "INFO"];
    const KEY: [&str; 9] = [
        "TYPE", "TTL", "PTTL", "STRLEN", "HLEN", "LLEN", "SCARD", "ZCARD", "XLEN",
    ];
    let refuse = || Error::bad_data("Choose a supported Valkey metadata command.");
    let command = value.as_array().ok_or_else(refuse)?;
    let name = command.first().and_then(Value::as_str).ok_or_else(refuse)?;
    match command.as_slice() {
        [_] => SERVER
            .into_iter()
            .find(|allowed| name.eq_ignore_ascii_case(allowed))
            .map(|allowed| (allowed, None))
            .ok_or_else(refuse),
        [_, key] => {
            let key = key
                .as_str()
                .filter(|value| !value.is_empty() && value.encode_utf16().count() <= 512)
                .ok_or_else(refuse)?;
            KEY.into_iter()
                .find(|allowed| name.eq_ignore_ascii_case(allowed))
                .map(|allowed| (allowed, Some(key)))
                .ok_or_else(refuse)
        }
        _ => Err(refuse()),
    }
}

async fn valkey(url: &str, name: &'static str, key: Option<&str>) -> Result<Value, Error> {
    let fail = || Error::bad_data("Valkey could not complete the metadata query.");
    let config = Config::from_url(url).map_err(|_| fail())?;
    let client = Client::new(
        config,
        Some(PerformanceConfig {
            default_command_timeout: STATEMENT_TIMEOUT,
            ..Default::default()
        }),
        Some(ConnectionConfig {
            connection_timeout: CONNECT_TIMEOUT,
            max_command_attempts: 1,
            ..Default::default()
        }),
        None,
    );
    let connection = client.connect();
    let result = async {
        tokio::time::timeout(CONNECT_TIMEOUT, client.wait_for_connect())
            .await
            .map_err(|_| fail())?
            .map_err(|_| fail())?;
        let hash = if key.is_some() {
            ClusterHash::FirstKey
        } else {
            ClusterHash::Random
        };
        let command = CustomCommand::new_static(name, hash, false);
        let value: RedisValue = client
            .custom(command, key.into_iter().collect::<Vec<_>>())
            .await
            .map_err(|_| fail())?;
        let rows = match value {
            RedisValue::Integer(value) => vec![vec![json!(name), json!(value)]],
            value => {
                let value = value.into_string().ok_or_else(fail)?;
                if name == "INFO" {
                    value
                        .lines()
                        .filter(|line| !line.starts_with('#'))
                        .filter_map(|line| line.split_once(':'))
                        .take(FETCH_ROWS)
                        .map(|(key, value)| vec![json!(key), json!(value)])
                        .collect()
                } else {
                    vec![vec![json!(name), json!(value)]]
                }
            }
        };
        Ok(bounded_result(vec!["Metric".into(), "Value".into()], rows))
    }
    .await;
    let _ = tokio::time::timeout(Duration::from_millis(250), client.quit()).await;
    connection.abort();
    result
}

fn bounded_result(mut columns: Vec<String>, mut rows: Vec<Vec<Value>>) -> Value {
    let truncated = columns.len() > MAX_COLUMNS || rows.len() > MAX_ROWS;
    columns.truncate(MAX_COLUMNS);
    rows.truncate(MAX_ROWS);
    for row in &mut rows {
        row.truncate(MAX_COLUMNS);
        for cell in row {
            match cell {
                Value::String(value) => value.truncate(truncate_cell(value).0.len()),
                Value::Array(_) | Value::Object(_) => {
                    let text = cell.to_string();
                    *cell = Value::String(truncate_cell(&text).0.to_owned());
                }
                _ => {}
            }
        }
    }
    json!({ "columns": columns, "rows": rows, "truncated": truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_single_read_only_select_is_admitted() {
        for engine in [SqlReadOnlyDialect::Postgres, SqlReadOnlyDialect::ClickHouse] {
            for sql in [
                "SELECTED 1",
                "SELECT 1; SELECT 2",
                "SELECT (1",
                "WITH c AS (SELECT 1) SELECT * FROM c",
                "SELECT 1 INTO another_table",
            ] {
                assert!(select(&json!(sql), engine).is_err(), "{sql}");
            }
            assert_eq!(select(&json!(" select 1; "), engine).ok(), Some("select 1"));
        }
        assert!(select(
            &json!("SELECT 1 FORMAT Null"),
            SqlReadOnlyDialect::ClickHouse
        )
        .is_err());
    }

    #[test]
    fn valkey_only_allows_metadata_commands_with_exact_arity() {
        assert_eq!(
            valkey_command(&json!(["ttl", "key"])).ok(),
            Some(("TTL", Some("key")))
        );
        assert_eq!(valkey_command(&json!(["ping"])).ok(), Some(("PING", None)));
        for command in [
            json!(["GET", "key"]),
            json!(["TTL"]),
            json!(["TYPE", ""]),
            json!(["INFO", "server"]),
        ] {
            assert!(valkey_command(&command).is_err());
        }
    }

    #[test]
    fn query_results_bound_rows_columns_and_complex_cells() {
        let mut row = vec![Value::Null; MAX_COLUMNS + 1];
        row[0] = json!({"details": "x".repeat(MAX_CELL_LENGTH)});
        row[1] = json!(4);
        let data = bounded_result(
            vec!["name".into(); MAX_COLUMNS + 1],
            vec![row; MAX_ROWS + 1],
        );
        assert_eq!(data["rows"].as_array().map(Vec::len), Some(MAX_ROWS));
        assert_eq!(data["columns"].as_array().map(Vec::len), Some(MAX_COLUMNS));
        assert_eq!(
            data["rows"][0][0].as_str().map(str::len),
            Some(MAX_CELL_LENGTH)
        );
        assert_eq!(data["rows"][0][1], 4);
        assert_eq!(data["truncated"], true);
    }

    #[tokio::test]
    async fn database_engines_require_their_own_configuration() {
        let console = Console::from_env(&EnvSource::new());
        for engine in ["postgres", "clickhouse", "valkey"] {
            let error = console.run(&json!({"engine": engine})).await.err();
            assert_eq!(
                error.map(|error| error.code),
                Some(ou_wire::ExceptionCode::NotFoundException)
            );
        }
    }

    #[test]
    fn clickhouse_console_urls_only_set_connection_and_database() {
        let config = clickhouse_config("https://reader:password@example.test:8443/analytics");
        assert_eq!(
            config.as_ref().map(|config| config.database.as_str()),
            Some("analytics")
        );
        assert_eq!(
            config.as_ref().map(|config| config.username.as_str()),
            Some("reader")
        );
        assert!(clickhouse_config("https://example.test/?readonly=1").is_none());
    }
}
