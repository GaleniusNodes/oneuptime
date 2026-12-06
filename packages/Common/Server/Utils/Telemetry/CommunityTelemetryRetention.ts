import ObjectID from "../../../Types/ObjectID";
import LogSeverity from "../../../Types/Log/LogSeverity";
import TelemetryRetentionConfig from "../../../Types/Telemetry/TelemetryRetentionConfig";
import { TELEMETRY_RETENTION_MAX_CONFIGURABLE_DAYS } from "../../../Types/Telemetry/TelemetryRetentionLimits";
import BillingConfig from "../../BillingConfig";
import EnterpriseEdition from "../../Enterprise/EnterpriseEdition";
import {
  IsEnterpriseEditionRequested,
  OneUptimeEdition,
} from "../../EnvironmentConfig";
import { z } from "zod";

const ENV_KEY: string = "ONEUPTIME_COMMUNITY_TELEMETRY_RETENTION";
const days: z.ZodNumber = z
  .number()
  .int()
  .min(1)
  .max(TELEMETRY_RETENTION_MAX_CONFIGURABLE_DAYS);
const signal: z.ZodObject<{ default: z.ZodOptional<z.ZodNumber> }> =
  z.strictObject({ default: days.optional() });
const signals: z.ZodObject = z.strictObject({
  logs: signal
    .extend({
      bySeverity: z.partialRecord(z.enum(LogSeverity), days).optional(),
    })
    .optional(),
  traces: signal
    .extend({
      byStatus: z.partialRecord(z.enum(["0", "1", "2"]), days).optional(),
    })
    .optional(),
  metrics: signal.optional(),
  profiles: signal.optional(),
  securityEvents: signal.optional(),
});

const identifier: z.ZodString = z.string().refine((value: string): boolean => {
  return ObjectID.isValidUUID(value) && value === value.toLowerCase();
});
const resourcePolicy: z.ZodObject = z.strictObject({
  days: days.optional(),
  signals: signals.optional(),
});
const projectPolicy: z.ZodObject = z.strictObject({
  signals: signals.optional(),
  resources: z.record(identifier, resourcePolicy).optional(),
});
const policy: z.ZodType<unknown> = signals.extend({
  projects: z.record(identifier, projectPolicy).optional(),
});

interface ResourcePolicy {
  days?: number;
  signals?: TelemetryRetentionConfig;
}

interface ProjectPolicy {
  signals?: TelemetryRetentionConfig;
  resources?: Record<string, ResourcePolicy>;
}

type CommunityPolicy = TelemetryRetentionConfig & {
  projects?: Record<string, ProjectPolicy>;
};

function readCommunityTelemetryRetention(): CommunityPolicy | null {
  const raw: string | undefined = process.env[ENV_KEY];

  if (
    BillingConfig.IsBillingEnabled ||
    IsEnterpriseEditionRequested ||
    OneUptimeEdition === "enterprise" ||
    !raw?.trim()
  ) {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${ENV_KEY} must contain a JSON object.`);
  }

  const result: z.ZodSafeParseResult<unknown> = policy.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${ENV_KEY} expects retention policies with whole days from 1 to ${TELEMETRY_RETENTION_MAX_CONFIGURABLE_DAYS}.`,
    );
  }

  // JSON cannot supply undefined values to the optional parsed fields.
  return result.data as CommunityPolicy;
}

const retention: CommunityPolicy | null = readCommunityTelemetryRetention();

const { projects, ...installationSignals }: CommunityPolicy = retention || {};

export function getCommunityTelemetryRetention(
  projectId?: ObjectID,
): TelemetryRetentionConfig | null {
  if (!retention || EnterpriseEdition.isLoaded()) {
    return null;
  }

  const projectSignals: TelemetryRetentionConfig | undefined =
    projects?.[projectId?.toString().toLowerCase() || ""]?.signals;
  if (!projectSignals) {
    return installationSignals;
  }

  const merged: TelemetryRetentionConfig = {
    ...installationSignals,
    ...projectSignals,
  };

  if (projectSignals.logs && !projectSignals.logs.default) {
    merged.logs = {
      ...installationSignals.logs,
      bySeverity: {
        ...installationSignals.logs?.bySeverity,
        ...projectSignals.logs.bySeverity,
      },
    };
  }

  if (projectSignals.traces && !projectSignals.traces.default) {
    merged.traces = {
      ...installationSignals.traces,
      byStatus: {
        ...installationSignals.traces?.byStatus,
        ...projectSignals.traces.byStatus,
      },
    };
  }

  return merged;
}

export function getCommunityResourceRetention(
  projectId: ObjectID | undefined,
  resourceId: ObjectID | undefined,
): ResourcePolicy | undefined {
  return projectId && resourceId && !EnterpriseEdition.isLoaded()
    ? projects?.[projectId.toString().toLowerCase()]?.resources?.[
        resourceId.toString().toLowerCase()
      ]
    : undefined;
}
