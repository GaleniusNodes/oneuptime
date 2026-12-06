import { getPostgresDoctorHealth } from "../../../../API/AdminHealthProbes";
import RunCron from "../../Utils/Cron";
import {
  INSTANCE_HEALTH_JOB_TIMEOUT_IN_MINUTES,
  INSTANCE_HEALTH_LEASE_TTL_IN_SECONDS,
  runWithInstanceHealthLease,
} from "./InstanceHealthLock";
import {
  evaluateInstanceHealthNotification,
  InstanceHealthCheckResult,
} from "./InstanceHealthNotification";
import { InstanceHealthLogEventType } from "Common/Models/DatabaseModels/InstanceHealthLog";
import EnterpriseEdition from "Common/Server/Enterprise/EnterpriseEdition";
import { IsBillingEnabled } from "Common/Server/EnvironmentConfig";
import PostgresAppInstance from "Common/Server/Infrastructure/PostgresDatabase";
import Redis from "Common/Server/Infrastructure/Redis";
import { withReadTimeout } from "Common/Server/Utils/InstanceHealth/InstanceCapacity";
import { getLatestInstanceHealthLog } from "Common/Server/Utils/InstanceHealth/InstanceCapacityReader";
import {
  getQueueRedisInfoSnapshot,
  getRedisInfoSnapshot,
  RedisInfoSnapshot,
} from "Common/Server/Utils/InstanceHealth/RedisHealth";
import logger from "Common/Server/Utils/Logger";
import OneUptimeDate from "Common/Types/Date";
import EmailTemplateType from "Common/Types/Email/EmailTemplateType";
import {
  POSTGRES_WRAPAROUND_FIX_PERCENT,
  POSTGRES_WRAPAROUND_WARN_PERCENT,
  POSTGRES_XID_WRAPAROUND_LIMIT,
} from "Common/Types/InstallationHealth/InstallationHealth";
import { EVERY_FIVE_MINUTE } from "Common/Utils/CronTime";

const JOB_NAME: string = "InstanceHealth:EvaluateCommunityDatabaseHealth";
const GIB: number = 1024 ** 3;

function utilizationCheck(
  name: string,
  observedPercent: number | null,
  remediation: string,
): InstanceHealthCheckResult | null {
  if (observedPercent === null || !Number.isFinite(observedPercent)) {
    return null;
  }
  const formatted: string = observedPercent.toFixed(1) + "%";
  return {
    isBreaching: observedPercent >= 80,
    isCritical: observedPercent >= 95,
    subject: `${name} utilization is high`,
    badgeText: name,
    details: [{ title: "Utilization", text: formatted }],
    remediation,
    breachMessage: `${name} utilization reached ${formatted}.`,
    resolvedMessage: `${name} utilization returned to its normal range.`,
    observedPercent,
    thresholdPercent: 80,
  };
}

interface DatabaseSize {
  usedBytes: string;
  retainedBytes: string;
  invalidSlots: string;
}

async function getDatabaseSize(): Promise<DatabaseSize | null> {
  const db: ReturnType<typeof PostgresAppInstance.getDataSource> =
    PostgresAppInstance.getDataSource();
  if (!db?.isInitialized) {
    return null;
  }
  const rows: Array<DatabaseSize> = await db.query(
    `SELECT pg_database_size(current_database())::text AS "usedBytes",
      COALESCE(MAX(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)), 0)::text AS "retainedBytes",
      COUNT(*) FILTER (WHERE wal_status IN ('lost', 'unreserved'))::text AS "invalidSlots"
    FROM pg_replication_slots`,
  );
  return rows[0] ?? null;
}

type RedisSource = [string, RedisInfoSnapshot | null];

async function valkeyChanges(
  snapshots: ReadonlyArray<RedisSource>,
): Promise<{ evictions: number; rejections: number }> {
  const client: ReturnType<typeof Redis.getClient> = Redis.getClient();
  const total: { evictions: number; rejections: number } = {
    evictions: 0,
    rejections: 0,
  };
  if (!client) {
    return total;
  }
  for (const [source, snapshot] of snapshots) {
    if (!snapshot) {
      continue;
    }
    const key: string = `galenius:health:valkey-counters:${source}`;
    const prior: string | null = await client.get(key);
    const [uptime, evictions, rejections]: Array<number> = (prior || "")
      .split(":")
      .map(Number);
    if (
      Number.isFinite(uptime) &&
      Number.isFinite(evictions) &&
      Number.isFinite(rejections) &&
      uptime! <= snapshot.uptimeInSeconds
    ) {
      total.evictions += Math.max(0, snapshot.evictedKeys - evictions!);
      total.rejections += Math.max(
        0,
        snapshot.rejectedConnections - rejections!,
      );
    }
    await client.set(
      key,
      [
        snapshot.uptimeInSeconds,
        snapshot.evictedKeys,
        snapshot.rejectedConnections,
      ].join(":"),
      "EX",
      900,
    );
  }
  return total;
}

function eventCountCheck(
  name: string,
  count: number | null,
  remediation: string,
): InstanceHealthCheckResult | null {
  if (count === null || !Number.isFinite(count)) {
    return null;
  }
  return {
    isBreaching: count > 0,
    isCritical: count > 0,
    subject: name,
    badgeText: "Database health",
    details: [{ title: "Affected events", text: String(count) }],
    remediation,
    breachMessage: `${name} (${count}).`,
    resolvedMessage: `${name} cleared.`,
  };
}

export function postgresWraparoundCheck(
  maxXidAge: number | null,
): InstanceHealthCheckResult | null {
  if (maxXidAge === null || !Number.isFinite(maxXidAge)) {
    return null;
  }

  const percent: number = (maxXidAge / POSTGRES_XID_WRAPAROUND_LIMIT) * 100;
  const age: string = String(Math.round(maxXidAge));
  return {
    isBreaching: percent >= POSTGRES_WRAPAROUND_WARN_PERCENT,
    isCritical: percent >= POSTGRES_WRAPAROUND_FIX_PERCENT,
    subject: "PostgreSQL transaction ID age is high",
    badgeText: "Transaction ID age",
    details: [{ title: "Oldest database transaction ID age", text: age }],
    remediation:
      "Check long-running transactions and autovacuum on the PostgreSQL primary.",
    breachMessage: `PostgreSQL transaction ID age reached ${age}.`,
    resolvedMessage:
      "PostgreSQL transaction ID age returned to its normal range.",
    observedPercent: percent,
    thresholdPercent: POSTGRES_WRAPAROUND_WARN_PERCENT,
  };
}

export function valkeyPersistenceCheck(
  primary: RedisInfoSnapshot | null,
  queue: RedisInfoSnapshot | null,
  isQueueSeparate: boolean,
): InstanceHealthCheckResult | null {
  const sources: Array<[string, RedisInfoSnapshot | null]> = [
    ["Primary Valkey", primary],
  ];
  if (isQueueSeparate) {
    sources.push(["Queue Valkey", queue]);
  }

  const details: Array<{ title: string; text: string }> = [];

  for (const [title, snapshot] of sources) {
    if (snapshot?.rdbLastBgsaveStatus === "err") {
      details.push({ title, text: "The last RDB snapshot failed." });
    }
    if (
      snapshot?.isAofEnabled &&
      (snapshot.aofLastWriteStatus === "err" ||
        snapshot.aofLastBgrewriteStatus === "err")
    ) {
      details.push({
        title,
        text: "An append-only file persistence operation failed.",
      });
    }
  }

  if (
    details.length === 0 &&
    sources.some(
      ([, snapshot]: [string, RedisInfoSnapshot | null]): boolean => {
        return !snapshot;
      },
    )
  ) {
    return null;
  }

  return {
    isBreaching: details.length > 0,
    isCritical: details.length > 0,
    subject: "Valkey persistence failed",
    badgeText: "Persistence",
    details,
    remediation:
      "Check free disk space, filesystem permissions and Valkey logs.",
    breachMessage: "Valkey reported a persistence failure.",
    resolvedMessage: "Valkey reports healthy persistence again.",
  };
}

async function evaluate(): Promise<void> {
  const isEnabled: boolean =
    process.env["ONEUPTIME_COMMUNITY_DATABASE_HEALTH_ALERTS"] === "true";
  const loadPostgres: () => ReturnType<
    typeof getPostgresDoctorHealth
  > = (): ReturnType<typeof getPostgresDoctorHealth> => {
    return (postgresSnapshot ??= getPostgresDoctorHealth());
  };
  let postgresSnapshot: ReturnType<typeof getPostgresDoctorHealth> | undefined;
  let databaseSize: ReturnType<typeof getDatabaseSize> | undefined;
  let valkeySnapshot: Promise<Array<RedisSource>> | undefined;
  let changes: ReturnType<typeof valkeyChanges> | undefined;
  const loadValkey: () => Promise<Array<RedisSource>> = (): Promise<
    Array<RedisSource>
  > => {
    return (valkeySnapshot ??= Promise.all([
      getRedisInfoSnapshot(),
      Redis.isQueueValkeySeparate()
        ? getQueueRedisInfoSnapshot()
        : Promise.resolve(null),
    ]).then(
      ([primary, queue]: [
        RedisInfoSnapshot | null,
        RedisInfoSnapshot | null,
      ]): Array<RedisSource> => {
        return Redis.isQueueValkeySeparate()
          ? [
              ["primary", primary],
              ["queue", queue],
            ]
          : [["primary", primary]];
      },
    ));
  };
  const loadChanges: () => ReturnType<typeof valkeyChanges> = (): ReturnType<
    typeof valkeyChanges
  > => {
    return (changes ??= loadValkey().then(valkeyChanges));
  };
  const checks: Array<{
    eventType: InstanceHealthLogEventType;
    templateType: EmailTemplateType;
    read: () => Promise<InstanceHealthCheckResult | null>;
  }> = [
    {
      eventType: InstanceHealthLogEventType.PostgresWraparoundNotification,
      templateType: EmailTemplateType.PostgresHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        return postgresWraparoundCheck(
          (await loadPostgres())?.maxXidAge ?? null,
        );
      },
    },
    {
      eventType:
        InstanceHealthLogEventType.PostgresConnectionSaturationNotification,
      templateType: EmailTemplateType.PostgresHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const snapshot: Awaited<ReturnType<typeof getPostgresDoctorHealth>> =
          await loadPostgres();
        return utilizationCheck(
          "PostgreSQL connections",
          snapshot?.maxConnections && snapshot.totalConnections !== null
            ? (snapshot.totalConnections / snapshot.maxConnections) * 100
            : null,
          "Review connection pools, long-running queries and the primary's connection limit.",
        );
      },
    },
    {
      eventType: InstanceHealthLogEventType.PostgresStorageNotification,
      templateType: EmailTemplateType.PostgresHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const capacity: number = Number(
          process.env["ONEUPTIME_COMMUNITY_POSTGRES_CAPACITY_GIB"],
        );
        if (!(capacity > 0)) {
          return null;
        }
        const snapshot: DatabaseSize | null = await (databaseSize ??=
          getDatabaseSize());
        return utilizationCheck(
          "PostgreSQL database storage",
          snapshot
            ? (Number(snapshot.usedBytes) / (capacity * GIB)) * 100
            : null,
          "Review database growth and increase the allocated storage if needed.",
        );
      },
    },
    {
      eventType: InstanceHealthLogEventType.PostgresReplicationSlotNotification,
      templateType: EmailTemplateType.PostgresHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const snapshot: DatabaseSize | null = await (databaseSize ??=
          getDatabaseSize());
        if (!snapshot) {
          return null;
        }
        const budget: number = Number(
          process.env["ONEUPTIME_COMMUNITY_POSTGRES_WAL_BUDGET_GIB"] ?? 10,
        );
        const problemCount: number =
          Number(snapshot.invalidSlots) +
          Number(budget > 0 && Number(snapshot.retainedBytes) >= budget * GIB);
        return eventCountCheck(
          "PostgreSQL replication slot needs attention",
          problemCount,
          "Check inactive replication consumers, WAL retention and replica lag.",
        );
      },
    },
    {
      eventType: InstanceHealthLogEventType.RedisMemoryNotification,
      templateType: EmailTemplateType.RedisHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const values: Array<number> = (await loadValkey()).flatMap(
          ([, value]: RedisSource): Array<number> => {
            return typeof value?.memoryUtilizationPercent !== "number"
              ? []
              : [value.memoryUtilizationPercent];
          },
        );
        return utilizationCheck(
          "Valkey memory",
          values.length ? Math.max(...values) : null,
          "Check the primary and queue Valkey memory limits and headroom.",
        );
      },
    },
    {
      eventType:
        InstanceHealthLogEventType.RedisConnectionSaturationNotification,
      templateType: EmailTemplateType.RedisHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const values: Array<number> = (await loadValkey()).flatMap(
          ([, value]: RedisSource): Array<number> => {
            return typeof value?.clientUtilizationPercent !== "number"
              ? []
              : [value.clientUtilizationPercent];
          },
        );
        const rejections: number = (await loadChanges()).rejections;
        if (rejections) {
          return eventCountCheck(
            "Valkey rejected connections",
            rejections,
            "Check client connection counts and the Valkey maxclients configuration.",
          );
        }
        return utilizationCheck(
          "Valkey clients",
          values.length ? Math.max(...values) : null,
          "Check client connection counts and the Valkey maxclients configuration.",
        );
      },
    },
    {
      eventType: InstanceHealthLogEventType.RedisKeyEvictionNotification,
      templateType: EmailTemplateType.RedisHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const snapshots: Array<RedisSource> = await loadValkey();
        if (
          snapshots.some(([, snapshot]: RedisSource): boolean => {
            return !snapshot;
          })
        ) {
          return null;
        }
        return eventCountCheck(
          "Valkey evicted keys",
          (await loadChanges()).evictions,
          "Review the eviction policy and increase free memory to protect queue and cache keys.",
        );
      },
    },
    {
      eventType: InstanceHealthLogEventType.RedisPersistenceFailureNotification,
      templateType: EmailTemplateType.RedisHealthWarning,
      read: async (): Promise<InstanceHealthCheckResult | null> => {
        const [primary, queue] = await loadValkey();
        return valkeyPersistenceCheck(
          primary?.[1] ?? null,
          queue?.[1] ?? null,
          Redis.isQueueValkeySeparate(),
        );
      },
    },
  ];

  for (const check of checks) {
    try {
      await evaluateInstanceHealthNotification({
        eventType: check.eventType,
        templateType: check.templateType,
        healthRoute: "/health",
        healthPageButtonText: "View instance health",
        isEnabled,
        latestLog: await getLatestInstanceHealthLog(check.eventType),
        check: isEnabled
          ? await withReadTimeout(check.eventType, check.read)
          : null,
      });
    } catch (error) {
      logger.error(`${JOB_NAME}: unable to evaluate ${check.eventType}`);
      logger.error(error);
    }
  }
}

RunCron(
  JOB_NAME,
  {
    schedule: EVERY_FIVE_MINUTE,
    runOnStartup: false,
    timeoutInMS: OneUptimeDate.convertMinutesToMilliseconds(
      INSTANCE_HEALTH_JOB_TIMEOUT_IN_MINUTES,
    ),
  },
  async (): Promise<void> => {
    if (IsBillingEnabled || EnterpriseEdition.isLoaded()) {
      return;
    }

    await runWithInstanceHealthLease({
      jobName: JOB_NAME,
      lockLabel: "oneuptime:instance-health:community-databases",
      leaseTtlInSeconds: INSTANCE_HEALTH_LEASE_TTL_IN_SECONDS,
      run: evaluate,
    });
  },
);
