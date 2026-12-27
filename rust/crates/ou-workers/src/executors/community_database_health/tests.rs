use super::*;
use crate::catalog::{find_job_spec, JobDomain, JobKind};
use crate::executors::instance_capacity::insert_health_log;
use crate::queues::QueueName;
use crate::test_helpers::{test_deps, unreachable_pg_pool};
use serde_json::json;

type TestResult = Result<(), Box<dyn std::error::Error>>;

#[test]
fn catalog_schedules_the_worker_every_five_minutes() -> TestResult {
    let spec = find_job_spec(JOB_NAME, false).ok_or("Community database health job missing")?;
    assert_eq!(spec.domain, JobDomain::InstanceHealth);
    assert_eq!(spec.queue, QueueName::Worker);
    assert_eq!(spec.timeout_ms, 900_000);
    assert!(!spec.allow_overlap);
    assert!(matches!(
        spec.kind,
        JobKind::ScheduledCron {
            schedule: "*/5 * * * *",
            dev_schedule: None,
            run_on_startup: false,
        },
    ));
    Ok(())
}

#[test]
fn alerts_require_exact_opt_in_and_use_binary_gibibytes() {
    assert_eq!(
        Settings::from_env(&EnvSource::default()),
        Settings {
            enabled: false,
            storage_bytes: None,
            wal_bytes: Some(10.0 * GIB),
        },
    );
    for raw in ["false", "TRUE", " true ", "1"] {
        let env = EnvSource::from_pairs([(ALERTS, raw)]);
        assert!(!Settings::from_env(&env).enabled);
    }
    let env = EnvSource::from_pairs([
        (ALERTS, "true"),
        (CAPACITY_GIB, "12.5"),
        (WAL_BUDGET_GIB, "0"),
    ]);
    let settings = Settings::from_env(&env);
    assert_eq!(
        settings,
        Settings {
            enabled: true,
            storage_bytes: Some(12.5 * GIB),
            wal_bytes: None,
        },
    );
    assert!(Check::PostgresStorage.enabled(&settings));

    let env = EnvSource::from_pairs([
        (ALERTS, "true"),
        (CAPACITY_GIB, "invalid"),
        (WAL_BUDGET_GIB, "invalid"),
    ]);
    let settings = Settings::from_env(&env);
    assert!(!Check::PostgresStorage.enabled(&settings));
    assert!(Check::PostgresSlots.enabled(&settings));
    assert_eq!(settings.wal_bytes, Some(10.0 * GIB));
}

#[test]
fn postgres_checks_use_the_legacy_boundaries_and_keep_unknown_readings_unknown() -> TestResult {
    let settings = Settings {
        enabled: true,
        storage_bytes: Some(100.0),
        wal_bytes: Some(10.0 * GIB),
    };
    for (age, breaching, critical) in [
        (999_999_999, false, false),
        (1_000_000_000, true, false),
        (1_500_000_000, true, true),
    ] {
        let readings = Readings {
            xid_age: Some(age),
            ..Readings::default()
        };
        let check = Check::PostgresWraparound
            .evaluate(&readings, &settings)
            .ok_or("missing xid check")?;
        assert_eq!(
            (check.is_breaching, check.is_critical),
            (breaching, critical)
        );
        assert_eq!(check.threshold_percent, Some(50));
        assert!(Check::PostgresConnections
            .evaluate(&readings, &settings)
            .is_none());
    }
    for (used, breaching, critical) in [(79, false, false), (80, true, false), (95, true, true)] {
        let readings = Readings {
            connections: Some((100, used)),
            database_bytes: Some(used),
            ..Readings::default()
        };
        for check in [Check::PostgresConnections, Check::PostgresStorage] {
            let check = check
                .evaluate(&readings, &settings)
                .ok_or("missing utilization check")?;
            assert_eq!(
                (check.is_breaching, check.is_critical),
                (breaching, critical)
            );
            assert_eq!(check.threshold_percent, Some(80));
        }
    }

    assert_eq!(
        slot_problems(Some(10.0 * GIB - 1.0), 0, settings.wal_bytes),
        Some(0)
    );
    assert_eq!(
        slot_problems(Some(10.0 * GIB), 2, settings.wal_bytes),
        Some(3)
    );
    assert_eq!(slot_problems(Some(10.0 * GIB), 2, None), Some(2));
    assert_eq!(slot_problems(None, 1, settings.wal_bytes), Some(1));
    assert_eq!(slot_problems(None, 0, settings.wal_bytes), None);
    Ok(())
}

#[test]
fn valkey_counter_deltas_keep_the_existing_baseline_format_and_skip_resets() -> TestResult {
    let raw = "uptime_in_seconds:90\r\nevicted_keys:12\r\nrejected_connections:8\r\n";
    let current =
        CounterReading::from_info(&ValkeyInfo::parse(raw)).ok_or("counter reading missing")?;
    assert_eq!(current.encode(), "90:12:8");
    assert_eq!(
        CounterReading::parse(&current.encode()).as_ref(),
        Some(&current)
    );
    assert_eq!(
        current.changes_from(CounterReading::parse("80:9:5")),
        CounterChanges {
            evictions: 3,
            rejections: 3
        },
    );
    assert_eq!(
        current.changes_from(CounterReading::parse("80:15:7")),
        CounterChanges {
            evictions: 0,
            rejections: 1
        },
    );
    for raw in ["120:10:7", "bad:value", ""] {
        assert_eq!(
            current.changes_from(CounterReading::parse(raw)),
            CounterChanges::default()
        );
    }
    assert!(CounterReading::from_info(&ValkeyInfo::parse("uptime_in_seconds:90")).is_none());
    Ok(())
}

#[test]
fn valkey_rejections_take_precedence_and_persistence_requires_evidence() -> TestResult {
    let raw = "used_memory:95\r\nmaxmemory:100\r\nconnected_clients:2\r\nmaxclients:10\r\n";
    let mut readings = Readings {
        valkey: Some(ValkeyReading {
            info: ValkeyInfo::parse(raw),
            connected_clients: info_count(raw, "connected_clients"),
            max_clients: info_count(raw, "maxclients"),
            changes: Some(CounterChanges {
                evictions: 0,
                rejections: 2,
            }),
        }),
        ..Readings::default()
    };
    let settings = Settings::from_env(&EnvSource::from_pairs([(ALERTS, "true")]));
    let connection = Check::ValkeyConnections
        .evaluate(&readings, &settings)
        .ok_or("missing client check")?;
    assert!(connection.is_critical);
    assert_eq!(connection.subject, "Valkey rejected connections");
    let memory = Check::ValkeyMemory
        .evaluate(&readings, &settings)
        .ok_or("missing memory check")?;
    assert!(memory.is_critical);
    let eviction = Check::ValkeyEvictions
        .evaluate(&readings, &settings)
        .ok_or("missing eviction check")?;
    assert!(!eviction.is_breaching);
    let valkey = readings.valkey.as_mut().ok_or("missing Valkey reading")?;
    valkey.changes = None;
    assert!(Check::ValkeyConnections
        .evaluate(&readings, &settings)
        .is_none());
    let valkey = readings.valkey.as_mut().ok_or("missing Valkey reading")?;
    valkey.connected_clients = Some(8);
    assert!(Check::ValkeyConnections
        .evaluate(&readings, &settings)
        .is_some_and(|check| check.is_breaching));

    let failed =
        ValkeyInfo::parse("rdb_last_bgsave_status:err\naof_enabled:1\naof_last_write_status:err");
    let check = persistence(&failed).ok_or("missing persistence failure")?;
    assert!(check.is_critical);
    assert_eq!(check.details.len(), 2);

    let healthy =
        ValkeyInfo::parse("rdb_last_bgsave_status:ok\naof_enabled:0\naof_last_write_status:err");
    assert!(persistence(&healthy).is_some_and(|check| !check.is_breaching));
    assert!(persistence(&ValkeyInfo::parse("aof_enabled:0")).is_none());
    assert!(persistence(&ValkeyInfo::parse(
        "rdb_last_bgsave_status:ok\naof_enabled:1"
    ))
    .is_none());
    Ok(())
}

#[tokio::test]
async fn opted_in_billing_and_enterprise_installations_skip_before_the_lease() -> TestResult {
    let deps =
        test_deps(unreachable_pg_pool()?).with_env(EnvSource::from_pairs([(ALERTS, "true")]));
    let deadline = JobDeadline::none();
    assert_eq!(
        evaluate(&deps.clone().with_billing_enabled(true), &deadline).await?,
        0
    );
    assert_eq!(
        evaluate(&deps.with_enterprise_edition(true), &deadline).await?,
        0
    );
    Ok(())
}

#[tokio::test]
async fn disabling_alerts_resolves_existing_legacy_streams() -> TestResult {
    let Some((_db, pool)) = ou_db_pg::testing::fresh_pool().await? else {
        return Ok(());
    };
    ou_jobs::PgJobQueue::new(pool.clone())
        .ensure_schema()
        .await?;
    let event_type = Check::PostgresWraparound.event_type();
    insert_health_log(
        &pool,
        event_type,
        "NotificationActive",
        "Existing alert",
        None,
        None,
        None,
        None,
        None,
        json!({"notifiedAsCritical": true}),
    )
    .await?;
    let deps = test_deps(pool.clone());
    assert_eq!(evaluate(&deps, &JobDeadline::none()).await?, 8);
    let latest = read_latest_health_log(&pool, event_type)
        .await?
        .ok_or("missing alert stream")?;
    assert_eq!(latest.status, "Resolved");
    assert_eq!(
        latest.metadata,
        json!({"resolutionReason": "NotificationsDisabled"})
    );
    Ok(())
}

#[tokio::test]
async fn postgres_probes_read_all_four_metrics_from_the_application_pool() -> TestResult {
    let Some((_db, pool)) = ou_db_pg::testing::fresh_pool().await? else {
        return Ok(());
    };
    let settings = Settings::from_env(&EnvSource::from_pairs([
        (ALERTS, "true"),
        (CAPACITY_GIB, "10"),
    ]));
    let readings = Readings::load(&test_deps(pool), &settings).await;
    assert!(readings.xid_age.is_some());
    assert!(readings
        .connections
        .is_some_and(|(max, total)| max > 0 && total > 0));
    assert!(readings.database_bytes.is_some_and(|bytes| bytes > 0));
    assert!(readings.slots.is_some());
    Ok(())
}
