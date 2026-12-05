import { afterEach, describe, expect, jest, test } from "@jest/globals";
import type { StatusPageAccessRules } from "../../../Server/Utils/StatusPage/StatusPageAccessRules";

const originalEnv: NodeJS.ProcessEnv = process.env;
const ID: string = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";

function configure(policy: string): void {
  jest.resetModules();
  process.env = {
    ...originalEnv,
    BILLING_ENABLED: "false",
    ONEUPTIME_COMMUNITY_IP_ALLOWLISTS: policy,
  };
}

afterEach(() => {
  process.env = originalEnv;
  jest.resetModules();
});

describe("Community public resource IP policy", () => {
  test("limits configured resources and normalizes client addresses", async () => {
    configure(
      JSON.stringify({
        statusPages: { [ID]: ["203.0.113.0/24", "2001:DB8::9"] },
        forms: { [ID]: ["192.0.2.1"] },
      }),
    );
    const { isAllowedByCommunityIpAllowlist: allows, PublicResource } =
      await import("../../../Server/Utils/CommunityIpAllowlists");
    const { default: ObjectID } = await import("../../../Types/ObjectID");
    const id: typeof ObjectID.prototype = new ObjectID(ID);

    expect(allows(PublicResource.StatusPage, id, "::ffff:203.0.113.1")).toBe(
      true,
    );
    expect(allows(PublicResource.StatusPage, id, "2001:db8:0:0:0:0:0:9")).toBe(
      true,
    );
    expect(allows(PublicResource.StatusPage, id, "192.0.2.1")).toBe(false);
    expect(allows(PublicResource.StatusPage, id, undefined)).toBe(false);
    expect(allows(PublicResource.Form, id, "192.0.2.1")).toBe(true);
    expect(allows(PublicResource.Dashboard, id, undefined)).toBe(true);
  });

  test("applies the operator policy to public dashboard decisions", async () => {
    configure(JSON.stringify({ dashboards: { [ID]: ["203.0.113.1"] } }));
    const { default: PublicDashboardAccessPolicy, PublicDashboardAccess } =
      await import("../../../Server/Utils/Dashboard/PublicDashboardAccess");
    const { default: Dashboard } = await import(
      "../../../Models/DatabaseModels/Dashboard"
    );
    const { default: ObjectID } = await import("../../../Types/ObjectID");
    const dashboard: InstanceType<typeof Dashboard> = new Dashboard();
    dashboard.id = new ObjectID(ID);
    dashboard.isPublicDashboard = true;

    expect(
      PublicDashboardAccessPolicy.decide({
        dashboard,
        visitor: {
          clientIp: "203.0.113.1",
          hasUnlockCookie: false,
          hasSignedInSession: false,
        },
      }).access,
    ).toBe(PublicDashboardAccess.Granted);
    expect(
      PublicDashboardAccessPolicy.decide({
        dashboard,
        visitor: {
          clientIp: "192.0.2.1",
          hasUnlockCookie: false,
          hasSignedInSession: false,
        },
      }).access,
    ).toBe(PublicDashboardAccess.Forbidden);
  });

  test("keeps configured status pages out of shared caches", async () => {
    configure(JSON.stringify({ statusPages: { [ID]: ["203.0.113.1"] } }));
    const { default: StatusPageAccessRulesUtil } = await import(
      "../../../Server/Utils/StatusPage/StatusPageAccessRules"
    );
    const { default: ObjectID } = await import("../../../Types/ObjectID");
    const rules: StatusPageAccessRules = {
      isArchived: false,
      isPublicStatusPage: true,
      ipWhitelist: "",
      enableMasterPassword: false,
      hasMasterPassword: false,
      requireSsoForLogin: false,
      privateUserSessionLengthInHours: undefined,
    };

    expect(
      StatusPageAccessRulesUtil.isOpenToEveryone(rules, new ObjectID(ID)),
    ).toBe(false);
    expect(
      StatusPageAccessRulesUtil.getImageCacheControl(rules, new ObjectID(ID)),
    ).toMatch(/^private/);
    expect(
      StatusPageAccessRulesUtil.isOpenToEveryone(rules, ObjectID.generate()),
    ).toBe(true);
  });

  test.each([
    "{",
    JSON.stringify({ statusPages: { [ID]: [] } }),
    JSON.stringify({ statusPages: { [ID]: ["203.0.113.0/0"] } }),
    JSON.stringify({ forms: { "bad-id": ["192.0.2.1"] } }),
    JSON.stringify({ dashboard: { [ID]: ["192.0.2.1"] } }),
  ])(
    "rejects malformed configuration at startup (%s)",
    async (policy: string) => {
      configure(policy);

      await expect(
        import("../../../Server/Utils/CommunityIpAllowlists"),
      ).rejects.toThrow("ONEUPTIME_COMMUNITY_IP_ALLOWLISTS");
    },
  );
});
