import { afterEach, describe, expect, jest, test } from "@jest/globals";

const originalEnv: NodeJS.ProcessEnv = process.env;
const page: string = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";

function configure(value: string): void {
  jest.resetModules();
  process.env = {
    ...originalEnv,
    BILLING_ENABLED: "false",
    ONEUPTIME_EDITION: "community",
    ONEUPTIME_COMMUNITY_STATUS_PAGE_POLICIES: value,
  };
}

afterEach(() => {
  process.env = originalEnv;
  jest.resetModules();
});

describe("Community status page policies", () => {
  test("narrows stored session limits and passes normalized subscription policies to SQL", async () => {
    configure(
      JSON.stringify({
        [page]: {
          maxReaderSessionHours: 8,
          privateSubscribersOnly: true,
          subscriberEmailDomains: "@Example.COM, operations.example.net",
        },
      }),
    );
    const {
      getCommunityReaderSessionHoursParameter,
      getCommunitySubscriberPoliciesParameter,
      getEffectiveReaderSessionHours,
    } = await import(
      "../../../../Server/Utils/StatusPage/CommunityStatusPagePolicy"
    );
    const { default: ObjectID } = await import("../../../../Types/ObjectID");
    const pageId: InstanceType<typeof ObjectID> = new ObjectID(page);

    expect(getEffectiveReaderSessionHours(pageId, 12)).toBe(8);
    expect(getEffectiveReaderSessionHours(pageId, 2)).toBe(2);
    expect(getEffectiveReaderSessionHours(ObjectID.generate(), 12)).toBe(12);
    expect(JSON.parse(getCommunityReaderSessionHoursParameter()!)).toEqual({
      [page]: 8,
    });
    expect(
      JSON.parse(getCommunitySubscriberPoliciesParameter()!),
    ).toMatchObject({
      [page]: {
        privateSubscribersOnly: true,
        subscriberEmailDomains: "example.com\noperations.example.net",
      },
    });
  });

  test("refuses bad hours and domains at startup", async () => {
    configure(
      JSON.stringify({
        [page]: {
          maxReaderSessionHours: 0,
          subscriberEmailDomains: "localhost",
        },
      }),
    );
    await expect(
      import("../../../../Server/Utils/StatusPage/CommunityStatusPagePolicy"),
    ).rejects.toThrow("ONEUPTIME_COMMUNITY_STATUS_PAGE_POLICIES");
  });

  test("uses the stored restrictions in a deployed Enterprise image", async () => {
    configure("invalid");
    process.env["ONEUPTIME_EDITION"] = "enterprise";

    const { getCommunityReaderSessionHoursParameter } = await import(
      "../../../../Server/Utils/StatusPage/CommunityStatusPagePolicy"
    );
    expect(getCommunityReaderSessionHoursParameter()).toBeNull();
  });
});
