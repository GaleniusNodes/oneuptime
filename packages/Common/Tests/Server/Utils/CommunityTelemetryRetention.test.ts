import { afterEach, describe, expect, jest, test } from "@jest/globals";
import LogSeverity from "../../../Types/Log/LogSeverity";
import TelemetryRetentionConfig, {
  resolveTelemetryRetentionInDays,
} from "../../../Types/Telemetry/TelemetryRetentionConfig";

const originalEnv: NodeJS.ProcessEnv = process.env;

function configure(retention: string): void {
  jest.resetModules();
  process.env = {
    ...originalEnv,
    BILLING_ENABLED: "false",
    ONEUPTIME_COMMUNITY_TELEMETRY_RETENTION: retention,
  };
}

afterEach(() => {
  process.env = originalEnv;
  jest.resetModules();
});

describe("Community telemetry retention", () => {
  test("uses signal and severity settings and preserves the cap", async () => {
    configure(
      '{"logs":{"default":7,"bySeverity":{"Error":30}},"traces":{"byStatus":{"2":14}}}',
    );
    const { getCommunityTelemetryRetention } = await import(
      "../../../Server/Utils/Telemetry/CommunityTelemetryRetention"
    );
    const projectConfig: TelemetryRetentionConfig | null =
      getCommunityTelemetryRetention();

    expect(
      resolveTelemetryRetentionInDays({ pillar: "logs", projectConfig }),
    ).toBe(7);
    expect(
      resolveTelemetryRetentionInDays({
        pillar: "logs",
        bucketKey: LogSeverity.Error,
        projectConfig,
        maxRetentionInDays: 20,
      }),
    ).toBe(20);
    expect(
      resolveTelemetryRetentionInDays({
        pillar: "traces",
        bucketKey: 2,
        projectConfig,
      }),
    ).toBe(14);
    expect(
      resolveTelemetryRetentionInDays({
        pillar: "metrics",
        projectConfig,
        projectRetentionInDays: 10,
      }),
    ).toBe(10);
  });

  test("rejects unknown severity names instead of ignoring them", async () => {
    configure('{"logs":{"bySeverity":{"ERROR":30}}}');

    await expect(
      import("../../../Server/Utils/Telemetry/CommunityTelemetryRetention"),
    ).rejects.toThrow("ONEUPTIME_COMMUNITY_TELEMETRY_RETENTION");
  });
});
