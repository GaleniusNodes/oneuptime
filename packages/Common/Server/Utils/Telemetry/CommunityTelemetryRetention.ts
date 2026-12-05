import LogSeverity from "../../../Types/Log/LogSeverity";
import TelemetryRetentionConfig from "../../../Types/Telemetry/TelemetryRetentionConfig";
import { TELEMETRY_RETENTION_MAX_CONFIGURABLE_DAYS } from "../../../Types/Telemetry/TelemetryRetentionLimits";
import BillingConfig from "../../BillingConfig";
import EnterpriseEdition from "../../Enterprise/EnterpriseEdition";
import { IsEnterpriseEditionRequested } from "../../EnvironmentConfig";
import { z } from "zod";

const ENV_KEY: string = "ONEUPTIME_COMMUNITY_TELEMETRY_RETENTION";
const days: z.ZodNumber = z
  .number()
  .int()
  .min(1)
  .max(TELEMETRY_RETENTION_MAX_CONFIGURABLE_DAYS);
const signal: z.ZodObject<{ default: z.ZodOptional<z.ZodNumber> }> =
  z.strictObject({ default: days.optional() });
const policy: z.ZodType<unknown> = z.strictObject({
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

function readCommunityTelemetryRetention(): TelemetryRetentionConfig | null {
  const raw: string | undefined = process.env[ENV_KEY];

  if (
    BillingConfig.IsBillingEnabled ||
    IsEnterpriseEditionRequested ||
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
  return result.data as TelemetryRetentionConfig;
}

const retention: TelemetryRetentionConfig | null =
  readCommunityTelemetryRetention();

export function getCommunityTelemetryRetention(): TelemetryRetentionConfig | null {
  return retention && !EnterpriseEdition.isLoaded() ? retention : null;
}
