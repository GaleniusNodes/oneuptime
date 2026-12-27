import CloudCostAllocationFacts, {
  CloudCostPlatformResourceRow,
} from "../../../../Server/Utils/CloudCost/CloudCostAllocationFacts";
import {
  CloudCostAppFact,
  CloudCostEnvironmentFact,
} from "../../../../Server/Utils/CloudCost/CloudCostAllocationQuery";
import { ManagedCloudPlatform } from "../../../../Types/Cloud/CloudPlatform";
import { describe, expect, test } from "@jest/globals";

const run: ManagedCloudPlatform = ManagedCloudPlatform.GcpCloudRun;
const environments: Array<CloudCostEnvironmentFact> =
  CloudCostAllocationFacts.toEnvironmentFacts([
    { id: "East", platform: run, accountId: " A ", region: " EAST " },
    { id: "west", platform: run, accountId: "a", region: "west" },
    { id: "also-east", platform: run, accountId: "a", region: "east" },
    { id: "only", platform: run, accountId: "b", region: "east" },
    { id: "", platform: run, accountId: "b", region: "west" },
    { id: "ignored", platform: "", accountId: "b", region: "west" },
    {
      id: "bean",
      platform: ManagedCloudPlatform.AwsElasticBeanstalk,
      accountId: "b",
      region: "east",
    },
  ]);

function row(
  accountId: string,
  region: string,
  resourceId: string,
): CloudCostPlatformResourceRow {
  return { accountId, region, resourceId, service: " Cloud Run " };
}

describe("app platform cost facts", () => {
  test("only valid environments count towards platform uniqueness in each account", () => {
    expect(
      environments.map((env: CloudCostEnvironmentFact) => {
        return [
          env.id,
          env.accountId,
          env.region,
          env.isOnlyOfPlatformInAccount,
        ];
      }),
    ).toEqual([
      ["east", "a", "east", false],
      ["west", "a", "west", false],
      ["also-east", "a", "east", false],
      ["only", "b", "east", true],
      ["bean", "b", "east", true],
    ]);
  });

  test("keeps app and first-seen resource order, handles duplicates and scopes names to the matching environment", () => {
    const facts: Array<CloudCostAppFact> = CloudCostAllocationFacts.toAppFacts({
      environments,
      apps: [
        { id: "B", environmentId: "Only", name: " Checkout " },
        { id: "first", environmentId: "EAST", name: "checkout" },
        { id: "copy", environmentId: "east", name: "CHECKOUT" },
        { id: "second", environmentId: "also-east", name: "checkout" },
        { id: "missing", environmentId: "missing", name: "checkout" },
        {
          id: "tag",
          environmentId: "bean",
          name: "checkout",
          groupName: " Blue ",
        },
      ],
      rows: [
        row(" A ", " EAST ", "/services/Checkout/Z"),
        row("b", "", "/services/Checkout/B"),
        row("a", "east", "/services/checkout/z"),
        row("a", "east", "/services/checkout/A"),
        row("a", "east", "/services/other"),
        row("a", "east", "/no-name"),
        row("b", "west", "/services/checkout/other-region"),
        row("a", "", "/services/checkout/ambiguous"),
        row("a", "west", "/services/checkout/unrequested"),
        {
          ...row("b", "east", "/services/checkout/other-service"),
          service: "App Engine",
        },
      ],
    });
    const east: Array<string> = [
      "/services/checkout/z",
      "/services/checkout/a",
    ];
    expect(facts).toEqual([
      { id: "b", environmentId: "only", resourceIds: ["/services/checkout/b"] },
      { id: "first", environmentId: "east", resourceIds: east },
      { id: "copy", environmentId: "east", resourceIds: east },
      { id: "second", environmentId: "also-east", resourceIds: [] },
      { id: "missing", environmentId: "missing", resourceIds: [] },
      {
        id: "tag",
        environmentId: "bean",
        resourceIds: [],
        elasticBeanstalkName: "blue",
      },
    ]);
    expect(facts[1]!.resourceIds).not.toBe(facts[2]!.resourceIds);
  });

  test("a regionless row is ambiguous even if only one of two regions has a named app", () => {
    expect(
      CloudCostAllocationFacts.toAppFacts({
        environments: environments.slice(0, 2),
        apps: [{ id: "app", environmentId: "east", name: "checkout" }],
        rows: [row("a", " ", "/services/checkout")],
      })[0]!.resourceIds,
    ).toEqual([]);
  });
});
