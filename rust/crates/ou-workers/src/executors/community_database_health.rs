//! Opt-in database alerts for self-hosted Community installations. The checks
//! keep the legacy event streams and use the shared notification state machine.

use std::{fmt::Display, future::Future, time::Duration};

use chrono::Utc;
use ou_admin::valkey_health::ValkeyInfo;
use ou_cache::{CacheBackend, ValkeyCacheBackend};
use ou_config::{parse_number_env_var, EnvSource};
use serde_json::Value;
use sqlx::PgPool;

use crate::cron::HandlerError;
use crate::execution::JobDeadline;
use crate::executors::health_record::run_with_instance_health_lease;
use crate::executors::instance_capacity::read_latest_health_log;
use crate::executors::instance_health_notification::{
    evaluate_instance_health_notification, InstanceHealthCheckResult, InstanceHealthNotification,
};
use crate::executors::support::{failed, ExecutorDeps};
use crate::user_notifications::ChannelDispatcher;

pub(super) const JOB_NAME: &str = "InstanceHealth:EvaluateCommunityDatabaseHealth";
const LEASE: &str = "oneuptime:instance-health:community-databases";
const ALERTS: &str = "ONEUPTIME_COMMUNITY_DATABASE_HEALTH_ALERTS";
const CAPACITY_GIB: &str = "ONEUPTIME_COMMUNITY_POSTGRES_CAPACITY_GIB";
const WAL_BUDGET_GIB: &str = "ONEUPTIME_COMMUNITY_POSTGRES_WAL_BUDGET_GIB";
const GIB: f64 = 1_073_741_824.0;
const XID_WRAPAROUND_LIMIT: f64 = 2_000_000_000.0;
const READ_TIMEOUT: Duration = Duration::from_secs(10);
const VALKEY_COUNTER_KEY: &str = "galenius:health:valkey-counters:primary";
const VALKEY_COUNTER_TTL: Duration = Duration::from_secs(900);

#[derive(Debug, PartialEq)]
struct Settings {
    enabled: bool,
    storage_bytes: Option<f64>,
    wal_bytes: Option<f64>,
}

impl Settings {
    fn from_env(env: &EnvSource) -> Self {
        let mut warnings = Vec::new();
        let enabled = env.parse_switch(ALERTS, false, true, &mut warnings);
        let capacity = parse_number_env_var(env, CAPACITY_GIB, 0.0, 0.0, &mut warnings);
        let wal_budget = parse_number_env_var(env, WAL_BUDGET_GIB, 10.0, 0.0, &mut warnings);
        for warning in warnings {
            tracing::debug!(
                setting = %warning.key,
                "Invalid Community database health setting"
            );
        }
        let bytes = |gib: f64| {
            let bytes = gib * GIB;
            (bytes > 0.0 && bytes.is_finite()).then_some(bytes)
        };
        Self {
            enabled,
            storage_bytes: bytes(capacity),
            wal_bytes: bytes(wal_budget),
        }
    }
}

#[derive(Clone, Copy)]
enum Check {
    PostgresWraparound,
    PostgresConnections,
    PostgresStorage,
    PostgresSlots,
    ValkeyMemory,
    ValkeyConnections,
    ValkeyEvictions,
    ValkeyPersistence,
}

impl Check {
    const ALL: [Self; 8] = [
        Self::PostgresWraparound,
        Self::PostgresConnections,
        Self::PostgresStorage,
        Self::PostgresSlots,
        Self::ValkeyMemory,
        Self::ValkeyConnections,
        Self::ValkeyEvictions,
        Self::ValkeyPersistence,
    ];

    fn event_type(self) -> &'static str {
        match self {
            Self::PostgresWraparound => "PostgresWraparoundNotification",
            Self::PostgresConnections => "PostgresConnectionSaturationNotification",
            Self::PostgresStorage => "PostgresStorageNotification",
            Self::PostgresSlots => "PostgresReplicationSlotNotification",
            Self::ValkeyMemory => "RedisMemoryNotification",
            Self::ValkeyConnections => "RedisConnectionSaturationNotification",
            Self::ValkeyEvictions => "RedisKeyEvictionNotification",
            Self::ValkeyPersistence => "RedisPersistenceFailureNotification",
        }
    }

    fn template(self) -> &'static str {
        match self {
            Self::PostgresWraparound
            | Self::PostgresConnections
            | Self::PostgresStorage
            | Self::PostgresSlots => "PostgresHealthWarning.hbs",
            _ => "RedisHealthWarning.hbs",
        }
    }

    fn enabled(self, settings: &Settings) -> bool {
        // Removing the storage limit ends its open notification cycle.
        settings.enabled
            && (!matches!(self, Self::PostgresStorage) || settings.storage_bytes.is_some())
    }

    fn evaluate(
        self,
        readings: &Readings,
        settings: &Settings,
    ) -> Option<InstanceHealthCheckResult> {
        match self {
            Self::PostgresWraparound => wraparound(f64::from(readings.xid_age?)),
            Self::PostgresConnections => {
                let (max, total) = readings.connections?;
                utilization(
                    "PostgreSQL connections",
                    percent(total as f64, f64::from(max)),
                    "Review connection pools, long-running queries and the primary's connection limit.",
                )
            }
            Self::PostgresStorage => utilization(
                "PostgreSQL database storage",
                percent(readings.database_bytes? as f64, settings.storage_bytes?),
                "Review database growth and increase the allocated storage if needed.",
            ),
            Self::PostgresSlots => {
                let (retained, invalid) = readings.slots?;
                let count = slot_problems(retained, invalid, settings.wal_bytes)?;
                Some(events(
                    "PostgreSQL replication slot needs attention",
                    count,
                    "Check inactive replication consumers, WAL retention and replica lag.",
                ))
            }
            Self::ValkeyMemory => {
                let info = &readings.valkey.as_ref()?.info;
                utilization(
                    "Valkey memory",
                    percent(info.used_memory? as f64, info.max_memory? as f64),
                    "Check the Valkey memory limit and headroom.",
                )
            }
            Self::ValkeyConnections => {
                let valkey = readings.valkey.as_ref()?;
                let remediation =
                    "Check client connection counts and the Valkey maxclients configuration.";
                if let Some(changes) = valkey.changes.filter(|changes| changes.rejections > 0) {
                    return Some(events(
                        "Valkey rejected connections",
                        changes.rejections,
                        remediation,
                    ));
                }
                let check = utilization(
                    "Valkey clients",
                    percent(valkey.connected_clients? as f64, valkey.max_clients? as f64),
                    remediation,
                )?;
                (valkey.changes.is_some() || check.is_breaching).then_some(check)
            }
            Self::ValkeyEvictions => Some(events(
                "Valkey evicted keys",
                readings.valkey.as_ref()?.changes?.evictions,
                "Review the eviction policy and increase free memory to protect cache keys.",
            )),
            Self::ValkeyPersistence => persistence(&readings.valkey.as_ref()?.info),
        }
    }
}

#[derive(Default)]
struct Readings {
    xid_age: Option<i32>,
    connections: Option<(i32, i64)>,
    database_bytes: Option<i64>,
    slots: Option<(Option<f64>, i64)>,
    valkey: Option<ValkeyReading>,
}

impl Readings {
    async fn load(deps: &ExecutorDeps, settings: &Settings) -> Self {
        let pool = &deps.pool;
        let (xid_age, connections, database_bytes, slots, valkey) = tokio::join!(
            read(
                "PostgreSQL transaction ID age",
                sqlx::query_scalar("SELECT max(age(datfrozenxid)) FROM pg_database").fetch_one(pool),
            ),
            read(
                "PostgreSQL connections",
                sqlx::query_as(
                    "SELECT current_setting('max_connections')::int, COUNT(*) \
                     FROM pg_stat_activity WHERE backend_type = 'client backend'",
                )
                .fetch_one(pool),
            ),
            read_storage(pool, settings),
            read(
                "PostgreSQL replication slots",
                sqlx::query_as(
                    "SELECT CASE WHEN pg_is_in_recovery() THEN NULL
                                 ELSE COALESCE(MAX(pg_wal_lsn_diff(
                                     CASE WHEN NOT pg_is_in_recovery() THEN pg_current_wal_lsn() END,
                                     restart_lsn)), 0)::float8 END,
                            COUNT(*) FILTER (WHERE wal_status IN ('lost', 'unreserved'))
                     FROM pg_replication_slots",
                )
                .fetch_one(pool),
            ),
            read_valkey(deps.valkey.as_deref()),
        );
        Self {
            xid_age: xid_age.flatten(),
            connections,
            database_bytes,
            slots,
            valkey,
        }
    }
}

async fn read_storage(pool: &PgPool, settings: &Settings) -> Option<i64> {
    settings.storage_bytes?;
    read(
        "PostgreSQL database size",
        sqlx::query_scalar("SELECT pg_database_size(current_database())").fetch_one(pool),
    )
    .await
}

async fn read<T, E: Display>(name: &str, query: impl Future<Output = Result<T, E>>) -> Option<T> {
    match tokio::time::timeout(READ_TIMEOUT, query).await {
        Ok(Ok(value)) => Some(value),
        Ok(Err(err)) => {
            tracing::debug!(probe = name, error = %err, "{JOB_NAME}: reading unavailable");
            None
        }
        Err(_) => {
            tracing::warn!(probe = name, "{JOB_NAME}: reading timed out");
            None
        }
    }
}

fn percent(observed: f64, capacity: f64) -> Option<f64> {
    let percent = observed / capacity * 100.0;
    (observed >= 0.0 && capacity > 0.0 && percent.is_finite()).then_some(percent)
}

fn utilization(
    name: &str,
    observed: Option<f64>,
    remediation: &str,
) -> Option<InstanceHealthCheckResult> {
    let observed = observed?;
    Some(InstanceHealthCheckResult {
        is_breaching: observed >= 80.0,
        is_critical: observed >= 95.0,
        subject: format!("{name} utilization is high"),
        badge_text: name.to_string(),
        details: vec![("Utilization".to_string(), format!("{observed:.1}%"))],
        remediation: remediation.to_string(),
        breach_message: format!("{name} utilization reached {observed:.1}%."),
        resolved_message: format!("{name} utilization returned to its normal range."),
        observed_percent: Some(observed),
        threshold_percent: Some(80),
        metadata: Value::Null,
    })
}

fn wraparound(age: f64) -> Option<InstanceHealthCheckResult> {
    let observed = percent(age, XID_WRAPAROUND_LIMIT)?;
    Some(InstanceHealthCheckResult {
        is_breaching: observed >= 50.0,
        is_critical: observed >= 75.0,
        subject: "PostgreSQL transaction ID age is high".to_string(),
        badge_text: "Transaction ID age".to_string(),
        details: vec![(
            "Oldest database transaction ID age".to_string(),
            age.to_string(),
        )],
        remediation: "Check long-running transactions and autovacuum on the PostgreSQL primary."
            .to_string(),
        breach_message: format!("PostgreSQL transaction ID age reached {age}."),
        resolved_message: "PostgreSQL transaction ID age returned to its normal range.".to_string(),
        observed_percent: Some(observed),
        threshold_percent: Some(50),
        metadata: Value::Null,
    })
}

fn slot_problems(retained: Option<f64>, invalid: i64, budget: Option<f64>) -> Option<u64> {
    let invalid = u64::try_from(invalid).ok()?;
    match (budget, retained) {
        (Some(budget), Some(retained)) => Some(invalid + u64::from(retained >= budget)),
        (Some(_), None) if invalid == 0 => None,
        _ => Some(invalid),
    }
}

fn events(name: &str, count: u64, remediation: &str) -> InstanceHealthCheckResult {
    InstanceHealthCheckResult {
        is_breaching: count > 0,
        is_critical: count > 0,
        subject: name.to_string(),
        badge_text: "Database health".to_string(),
        details: vec![("Affected events".to_string(), count.to_string())],
        remediation: remediation.to_string(),
        breach_message: format!("{name} ({count})."),
        resolved_message: format!("{name} cleared."),
        observed_percent: None,
        threshold_percent: None,
        metadata: Value::Null,
    }
}

struct ValkeyReading {
    info: ValkeyInfo,
    connected_clients: Option<u64>,
    max_clients: Option<u64>,
    changes: Option<CounterChanges>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct CounterChanges {
    evictions: u64,
    rejections: u64,
}

#[derive(Debug, PartialEq, Eq)]
struct CounterReading {
    uptime: u64,
    counts: CounterChanges,
}

impl CounterReading {
    fn from_info(info: &ValkeyInfo) -> Option<Self> {
        Some(Self {
            uptime: info.uptime_seconds?,
            counts: CounterChanges {
                evictions: info.evicted_keys?,
                rejections: info.rejected_connections?,
            },
        })
    }

    fn parse(raw: &str) -> Option<Self> {
        let (uptime, counts) = raw.split_once(':')?;
        let (evictions, rejections) = counts.split_once(':')?;
        Some(Self {
            uptime: uptime.parse().ok()?,
            counts: CounterChanges {
                evictions: evictions.parse().ok()?,
                rejections: rejections.parse().ok()?,
            },
        })
    }

    fn encode(&self) -> String {
        format!(
            "{}:{}:{}",
            self.uptime, self.counts.evictions, self.counts.rejections
        )
    }

    fn changes_from(&self, prior: Option<Self>) -> CounterChanges {
        let Some(prior) = prior.filter(|prior| prior.uptime <= self.uptime) else {
            return CounterChanges::default();
        };
        CounterChanges {
            evictions: self.counts.evictions.saturating_sub(prior.counts.evictions),
            rejections: self
                .counts
                .rejections
                .saturating_sub(prior.counts.rejections),
        }
    }
}

async fn read_counter_changes(
    valkey: &ValkeyCacheBackend,
    info: &ValkeyInfo,
) -> Option<CounterChanges> {
    let current = CounterReading::from_info(info)?;
    let prior = read("Valkey counter baseline", valkey.get(VALKEY_COUNTER_KEY)).await?;
    let changes = current.changes_from(prior.as_deref().and_then(CounterReading::parse));
    let _ = read(
        "Valkey counter baseline update",
        valkey.set(VALKEY_COUNTER_KEY, current.encode(), VALKEY_COUNTER_TTL),
    )
    .await;
    Some(changes)
}

fn info_count(info: &str, name: &str) -> Option<u64> {
    info.lines().find_map(|line| {
        let (field, value) = line.split_once(':')?;
        (field == name).then_some(value)?.trim().parse().ok()
    })
}

async fn read_max_clients(valkey: &ValkeyCacheBackend, raw: &str) -> Option<u64> {
    if let Some(max_clients) = info_count(raw, "maxclients") {
        return Some(max_clients);
    }
    read("Valkey maxclients", valkey.config_get("maxclients"))
        .await??
        .trim()
        .parse()
        .ok()
}

async fn read_valkey(valkey: Option<&ValkeyCacheBackend>) -> Option<ValkeyReading> {
    let valkey = valkey?;
    let raw = read("Valkey INFO", valkey.info()).await?;
    let info = ValkeyInfo::parse(&raw);
    let (max_clients, changes) = tokio::join!(
        read_max_clients(valkey, &raw),
        read_counter_changes(valkey, &info),
    );
    Some(ValkeyReading {
        connected_clients: info_count(&raw, "connected_clients"),
        info,
        max_clients,
        changes,
    })
}

fn persistence(info: &ValkeyInfo) -> Option<InstanceHealthCheckResult> {
    let mut details = Vec::new();
    if info.rdb_last_save == "err" {
        details.push((
            "Primary Valkey".to_string(),
            "The last RDB snapshot failed.".to_string(),
        ));
    }
    if info.is_aof_enabled == Some(true)
        && (info.aof_last_write == "err" || info.aof_last_rewrite == "err")
    {
        details.push((
            "Primary Valkey".to_string(),
            "An append-only file persistence operation failed.".to_string(),
        ));
    }
    let failing = !details.is_empty();
    if !failing && (info.rdb_last_save != "ok" || !aof_is_healthy(info)) {
        return None;
    }
    Some(InstanceHealthCheckResult {
        is_breaching: failing,
        is_critical: failing,
        subject: "Valkey persistence failed".to_string(),
        badge_text: "Persistence".to_string(),
        details,
        remediation: "Check free disk space, filesystem permissions and Valkey logs.".to_string(),
        breach_message: "Valkey reported a persistence failure.".to_string(),
        resolved_message: "Valkey reports healthy persistence again.".to_string(),
        observed_percent: None,
        threshold_percent: None,
        metadata: Value::Null,
    })
}

fn aof_is_healthy(info: &ValkeyInfo) -> bool {
    match info.is_aof_enabled {
        Some(false) => true,
        Some(true) => info.aof_last_write == "ok" && info.aof_last_rewrite == "ok",
        None => false,
    }
}

pub(super) async fn evaluate(
    deps: &ExecutorDeps,
    deadline: &JobDeadline,
) -> Result<u64, HandlerError> {
    if deps.billing_enabled || deps.is_enterprise_edition || deadline.has_passed() {
        return Ok(0);
    }
    let result =
        run_with_instance_health_lease(deps, LEASE, || evaluate_under_lease(deps, deadline))
            .await?;
    Ok(result.unwrap_or_default())
}

async fn evaluate_under_lease(
    deps: &ExecutorDeps,
    deadline: &JobDeadline,
) -> Result<u64, HandlerError> {
    let settings = Settings::from_env(&deps.env);
    let readings = if settings.enabled {
        Readings::load(deps, &settings).await
    } else {
        Readings::default()
    };
    let dispatcher = ChannelDispatcher::from_executor_deps(deps);
    let now = Utc::now();
    let mut first_error = None;
    let mut evaluated = 0;
    for check in Check::ALL {
        if deadline.has_passed() {
            break;
        }
        let result = async {
            let latest = read_latest_health_log(&deps.pool, check.event_type()).await?;
            let notification = InstanceHealthNotification {
                event_type: check.event_type(),
                template: check.template(),
                health_route: "/health",
                health_page_button_text: "View instance health",
                is_enabled: check.enabled(&settings),
                check: check.evaluate(&readings, &settings),
            };
            evaluate_instance_health_notification(
                deps,
                &dispatcher,
                &notification,
                latest.as_ref(),
                now,
            )
            .await
        }
        .await;
        match result {
            Ok(_) => evaluated += 1,
            Err(error) => {
                tracing::error!(event_type = check.event_type(), %error, "{JOB_NAME}: evaluation failed");
                first_error.get_or_insert(error);
            }
        }
    }
    first_error.map_or(Ok(evaluated), |err| Err(failed(err)))
}

#[cfg(test)]
mod tests;
