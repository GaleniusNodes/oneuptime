import { afterEach, describe, expect, jest, test } from "@jest/globals";
import {
  getSessionEnd,
  SessionFacts,
  SessionLengthRule,
  SessionLengths,
} from "../../../Types/UserSession/SessionLength";

const originalEnv: NodeJS.ProcessEnv = process.env;

function configure(policy?: string, cloud: boolean = false): void {
  jest.resetModules();
  process.env = { ...originalEnv, BILLING_ENABLED: String(cloud) };
  delete process.env["ONEUPTIME_COMMUNITY_SESSION_POLICY"];

  if (policy !== undefined) {
    process.env["ONEUPTIME_COMMUNITY_SESSION_POLICY"] = policy;
  }
}

afterEach(() => {
  process.env = originalEnv;
  jest.resetModules();
});

describe("Community installation session policy", () => {
  test("preserves the default when unset", async () => {
    configure();
    const { getInstallationSessionLengths } = await import(
      "../../../Server/Utils/InstallationSessionPolicy"
    );

    await expect(getInstallationSessionLengths()).resolves.toBeNull();
  });

  test("applies the policy to standard and SSO session expiration", async () => {
    configure(
      JSON.stringify({
        sessionLengthInMinutes: 480,
        sessionIdleTimeoutInMinutes: 30,
        useSeparateSsoSessionLengths: true,
        ssoSessionLengthInMinutes: 240,
      }),
    );
    const { getInstallationSessionLengths } = await import(
      "../../../Server/Utils/InstallationSessionPolicy"
    );
    const lengths: SessionLengths | null =
      await getInstallationSessionLengths();
    const started: Date = new Date("2026-01-01T10:00:00Z");
    const facts: Omit<SessionFacts, "isSsoSignIn"> = {
      signedInAt: started,
      lastActiveAt: started,
    };

    expect(
      getSessionEnd({ ...facts, isSsoSignIn: false }, lengths).endsAt,
    ).toEqual(new Date("2026-01-01T10:30:00Z"));
    expect(
      getSessionEnd({ ...facts, isSsoSignIn: true }, lengths).endsAt,
    ).toEqual(new Date("2026-01-01T14:00:00Z"));
  });

  test("uses the standard limits for SSO unless configured separately", async () => {
    configure('{"sessionLengthInMinutes":60}');
    const { getInstallationSessionLengths } = await import(
      "../../../Server/Utils/InstallationSessionPolicy"
    );
    const limits: SessionLengthRule = {
      lengthInMinutes: 60,
      idleTimeoutInMinutes: null,
    };

    await expect(getInstallationSessionLengths()).resolves.toEqual({
      standard: limits,
      sso: limits,
    });
  });

  test("preserves Enterprise policy when the module is loaded", async () => {
    configure('{"sessionLengthInMinutes":60}');
    const { installFakeEnterpriseModule } = await import(
      "../Enterprise/FakeEnterpriseModule"
    );
    installFakeEnterpriseModule();
    const { getInstallationSessionLengths } = await import(
      "../../../Server/Utils/InstallationSessionPolicy"
    );

    await expect(getInstallationSessionLengths()).resolves.toBeNull();
  });

  test("ignores the setting on OneUptime Cloud", async () => {
    configure('{"sessionLengthInMinutes":60}', true);
    const { getInstallationSessionLengths } = await import(
      "../../../Server/Utils/InstallationSessionPolicy"
    );

    await expect(getInstallationSessionLengths()).resolves.toBeNull();
  });

  test.each([
    "{",
    "null",
    "[]",
    '{"sessionLenghtInMinutes":60}',
    '{"sessionLengthInMinutes":14}',
    '{"sessionIdleTimeoutInMinutes":"30"}',
    '{"useSeparateSsoSessionLengths":"true"}',
  ])(
    "rejects malformed configuration at startup (%s)",
    async (policy: string) => {
      configure(policy);

      await expect(
        import("../../../Server/Utils/InstallationSessionPolicy"),
      ).rejects.toThrow("ONEUPTIME_COMMUNITY_SESSION_POLICY");
    },
  );
});
