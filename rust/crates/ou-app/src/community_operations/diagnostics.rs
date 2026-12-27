use std::{
    future::Future,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use chrono::{SecondsFormat, Utc};
use ou_admin::{
    support_bundle_probes::{
        clickhouse_diagnostics, clickhouse_telemetry_ingestion, diagnostic_logs,
        postgres_cluster_health, postgres_diagnostics, queue_diagnostics,
    },
    valkey_health::ValkeyInfo,
    AdminState,
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::sync::{Mutex as AsyncMutex, OnceCell};

use super::{read_timeout, Error};

const HEALTH_CACHE_AGE: Duration = Duration::from_secs(5);
pub(super) const MAX_ROWS: usize = 250;
pub(super) const MAX_CELL_LENGTH: usize = 2000;

#[derive(Clone, Copy)]
struct Diagnostic {
    id: &'static str,
    label: &'static str,
    description: &'static str,
}

const CATALOG: [Diagnostic; 8] = [
    Diagnostic {
        id: "postgres",
        label: "PostgreSQL",
        description: "Database connections, replication, transaction age and lock waits.",
    },
    Diagnostic {
        id: "postgres-cluster",
        label: "PostgreSQL cluster",
        description: "Primary and replica health.",
    },
    Diagnostic {
        id: "valkey",
        label: "Valkey",
        description: "Memory, clients and persistence for the primary cache.",
    },
    Diagnostic {
        id: "queue-valkey",
        label: "Queue Valkey",
        description: "Health of the separate queue cache, when configured.",
    },
    Diagnostic {
        id: "queues",
        label: "Background queues",
        description: "Job counts, processing delays and recent failures.",
    },
    Diagnostic {
        id: "clickhouse",
        label: "ClickHouse cluster",
        description: "Disk, replica and mutation health for telemetry storage.",
    },
    Diagnostic {
        id: "ingestion",
        label: "Telemetry ingestion",
        description: "Recent log, trace and metric ingestion counts.",
    },
    Diagnostic {
        id: "logs",
        label: "Diagnostic logs",
        description: "Recent application and datastore diagnostic messages with known secret formats removed.",
    },
];

type DiagnosticRead = OnceCell<Result<Value, Error>>;

#[derive(Default)]
pub(super) struct Diagnostics {
    health: AsyncMutex<Option<(Instant, Value)>>,
    running: [Mutex<Weak<DiagnosticRead>>; CATALOG.len()],
}

impl Diagnostics {
    pub(super) async fn health(&self, admin: &AdminState) -> Value {
        // Concurrent health requests share the same in-process snapshot.
        let mut cache = self.health.lock().await;
        if let Some((_, answer)) = cache
            .as_ref()
            .filter(|(at, _)| at.elapsed() < HEALTH_CACHE_AGE)
        {
            return answer.clone();
        }
        let (postgres, valkey, clickhouse) = tokio::join!(
            timed_health("postgres", "PostgreSQL", postgres_health(admin)),
            timed_health("valkey", "Valkey", valkey_health(admin)),
            timed_health("clickhouse", "ClickHouse", clickhouse_health(admin)),
        );
        let answer = json!({
            "generatedAt": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            "checks": [postgres, valkey, clickhouse],
            "queries": CATALOG.map(|item| json!({
                "id": item.id, "label": item.label, "description": item.description,
            })),
        });
        *cache = Some((Instant::now(), answer.clone()));
        answer
    }

    pub(super) async fn run(&self, admin: &AdminState, id: &Value) -> Result<Value, Error> {
        let Some(index) = CATALOG.iter().position(|item| id.as_str() == Some(item.id)) else {
            return Err(Error::bad_data("Choose a diagnostic from the catalog."));
        };
        let diagnostic = CATALOG[index];
        let pending = {
            let mut slot = self.running[index].lock();
            slot.upgrade().unwrap_or_else(|| {
                let pending = Arc::new(OnceCell::new());
                *slot = Arc::downgrade(&pending);
                pending
            })
        };
        pending
            .get_or_init(|| async {
                let value =
                    read_timeout(diagnostic.label, diagnostic_read(admin, diagnostic.id)).await?;
                Ok(format_diagnostic(diagnostic.id, &value))
            })
            .await
            .clone()
    }
}

async fn timed_health(id: &str, label: &str, read: impl Future<Output = Option<bool>>) -> Value {
    let at = Instant::now();
    let (status, details) = match read_timeout(label, read).await.ok().flatten() {
        None => (
            "unavailable",
            "The service did not return a health reading.",
        ),
        Some(true) => (
            "degraded",
            "Review the diagnostics for elevated usage or active errors.",
        ),
        Some(false) => ("healthy", "The connectivity and health checks passed."),
    };
    json!({ "id": id, "label": label, "status": status, "details": details, "durationMs": at.elapsed().as_millis() as u64 })
}

async fn postgres_health(admin: &AdminState) -> Option<bool> {
    let (max, total, waiting): (i32, i64, i64) = sqlx::query_as(
        "SELECT current_setting('max_connections')::int, \
         count(*) FILTER (WHERE backend_type = 'client backend'), \
         count(*) FILTER (WHERE wait_event_type = 'Lock') FROM pg_stat_activity",
    )
    .fetch_one(admin.postgres_pool()?)
    .await
    .ok()?;
    Some(waiting > 0 || (max > 0 && total.saturating_mul(10) >= i64::from(max) * 9))
}

async fn clickhouse_health(admin: &AdminState) -> Option<bool> {
    let client = admin.clickhouse_client()?;
    client.ping().await.ok()?;
    let disks = client
        .query_readonly_json_rows::<Value>(
            "SELECT toFloat64(sum(free_space)) / nullIf(toFloat64(sum(total_space)), 0) \
             AS free_ratio FROM system.disks",
            5,
        )
        .await
        .ok();
    Some(
        disks
            .as_ref()
            .and_then(|rows| rows.first())
            .and_then(|row| row["free_ratio"].as_f64())
            .is_some_and(|ratio| ratio <= 0.1),
    )
}

async fn valkey_health(admin: &AdminState) -> Option<bool> {
    let raw = admin.cache_backend()?.as_valkey()?.info().await.ok()?;
    let info = ValkeyInfo::parse(&raw);
    let at_capacity = info
        .used_memory
        .zip(info.max_memory)
        .is_some_and(|(used, max)| max > 0 && u128::from(used) * 10 >= u128::from(max) * 9);
    Some(
        at_capacity
            || info.rdb_last_save == "err"
            || (info.is_aof_enabled == Some(true) && info.aof_last_write == "err"),
    )
}

async fn valkey_diagnostic(admin: &AdminState) -> Value {
    let Some(cache) = admin.cache_backend().and_then(|cache| cache.as_valkey()) else {
        return json!({ "connected": false, "configured": false,
            "note": "This OneUptime runs without Valkey: it keeps its cache, its counters and its locks itself." });
    };
    let Ok(raw) = cache.info().await else {
        return json!({ "connected": false });
    };
    let info = ValkeyInfo::parse(&raw);
    let count = |key| {
        raw.lines()
            .filter_map(|line| line.split_once(':'))
            .find_map(|(name, value)| {
                (name == key)
                    .then(|| value.trim().parse::<u64>().ok())
                    .flatten()
            })
    };
    json!({
        "connected": true,
        "usedMemoryInBytes": info.used_memory,
        "maxMemoryInBytes": info.max_memory,
        "maxMemoryPolicy": info.max_memory_policy,
        "connectedClients": count("connected_clients"),
        "maxClients": count("maxclients"),
        "blockedClients": count("blocked_clients"),
        "evictedKeys": info.evicted_keys,
        "rejectedConnections": info.rejected_connections,
        "rdbLastBgsaveStatus": info.rdb_last_save,
        "aofEnabled": info.is_aof_enabled,
        "aofLastWriteStatus": info.aof_last_write,
        "aofLastBgrewriteStatus": info.aof_last_rewrite,
    })
}

async fn diagnostic_read(admin: &AdminState, id: &str) -> Value {
    let postgres = admin.postgres_pool();
    let clickhouse = admin.clickhouse_client().map(Arc::as_ref);
    let cluster = &admin.health_settings().clickhouse_cluster;
    match id {
        "postgres" => postgres_diagnostics(postgres).await,
        "postgres-cluster" => postgres_cluster_health(postgres).await,
        "valkey" => valkey_diagnostic(admin).await,
        // The Rust worker stores jobs in PostgreSQL, as the support bundle does.
        "queue-valkey" => Value::Null,
        "queues" => queue_diagnostics(postgres).await,
        "clickhouse" => clickhouse_diagnostics(clickhouse, cluster).await,
        "ingestion" => clickhouse_telemetry_ingestion(clickhouse, cluster).await,
        "logs" => diagnostic_logs(admin, Utc::now()).await,
        _ => Value::Null,
    }
}

fn format_diagnostic(id: &str, value: &Value) -> Value {
    let mut rows = Vec::new();
    let mut truncated = false;
    flatten("", value, 0, &mut rows, &mut truncated);
    json!({ "id": id, "columns": ["Metric", "Value"], "rows": rows, "truncated": truncated })
}

fn flatten(path: &str, current: &Value, depth: usize, rows: &mut Vec<Value>, truncated: &mut bool) {
    if rows.len() >= MAX_ROWS || depth > 12 {
        *truncated = true;
        return;
    }
    let mut append = |key: &str, value: &Value| {
        let path = if path.is_empty() {
            key.to_owned()
        } else {
            format!("{path}.{key}")
        };
        flatten(&path, value, depth + 1, rows, truncated);
        if rows.len() >= MAX_ROWS {
            *truncated = true;
            return false;
        }
        true
    };
    match current {
        Value::Array(values) if !values.is_empty() => {
            for (index, value) in values.iter().enumerate() {
                if !append(&index.to_string(), value) {
                    break;
                }
            }
        }
        Value::Object(values) if !values.is_empty() => {
            for (key, value) in values {
                if !append(key, value) {
                    break;
                }
            }
        }
        Value::Array(_) => rows.push(json!([path, "[]"])),
        Value::Object(_) => rows.push(json!([path, "{}"])),
        value => {
            let path = if path.is_empty() { "value" } else { path };
            if let Some(text) = value.as_str() {
                let (limited, clipped) = truncate_cell(text);
                *truncated |= clipped;
                rows.push(json!([path, limited]));
            } else {
                rows.push(json!([path, value]));
            }
        }
    }
}

pub(super) fn truncate_cell(text: &str) -> (&str, bool) {
    let mut length = 0;
    for (index, ch) in text.char_indices() {
        length += ch.len_utf16();
        if length > MAX_CELL_LENGTH {
            return (&text[..index], true);
        }
    }
    (text, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostic_paths_and_cells_match_the_table_contract() {
        let result = format_diagnostic("postgres", &json!({ "checks": [null, {}, false] }));
        assert_eq!(
            result,
            json!({
                "id": "postgres", "columns": ["Metric", "Value"],
                "rows": [["checks.0", null], ["checks.1", "{}"], ["checks.2", false]],
                "truncated": false,
            })
        );
        let oversized = format_diagnostic("logs", &json!(vec!["x"; MAX_ROWS + 1]));
        assert_eq!(oversized["rows"].as_array().map(Vec::len), Some(MAX_ROWS));
        assert_eq!(oversized["truncated"], true);
        let long = "𐐷".repeat(MAX_CELL_LENGTH);
        let (limited, truncated) = truncate_cell(&long);
        assert!(truncated);
        assert_eq!(limited.encode_utf16().count(), MAX_CELL_LENGTH);
    }

    #[tokio::test]
    async fn health_errors_have_the_unavailable_contract() {
        let result = timed_health("valkey", "Valkey", async { None }).await;
        assert_eq!(result["status"], "unavailable");
        assert_eq!(result["id"], "valkey");
    }
}
