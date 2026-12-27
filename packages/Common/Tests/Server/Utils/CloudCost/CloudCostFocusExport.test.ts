import CloudAccount from "../../../../Models/DatabaseModels/CloudAccount";
import CloudConnection from "../../../../Models/DatabaseModels/CloudConnection";
import CloudAccountService from "../../../../Server/Services/CloudAccountService";
import CloudConnectionService from "../../../../Server/Services/CloudConnectionService";
import CloudCostFocusExport from "../../../../Server/Utils/CloudCost/CloudCostFocusExport";
import Includes from "../../../../Types/BaseDatabase/Includes";
import { CloudProvider } from "../../../../Types/Cloud/CloudPlatform";
import { LIMIT_PER_PROJECT } from "../../../../Types/Database/LimitMax";
import ObjectID from "../../../../Types/ObjectID";
import { afterEach, describe, expect, jest, test } from "@jest/globals";

function account(accountId: string, connectionId?: ObjectID): CloudAccount {
  const row: CloudAccount = new CloudAccount();
  row.id = ObjectID.generate();
  row.provider = CloudProvider.AWS;
  row.accountId = accountId;
  if (connectionId) {
    row.cloudConnectionId = connectionId;
  }
  return row;
}

afterEach(() => {
  jest.restoreAllMocks();
});

describe("billing accounts in FOCUS exports", () => {
  test("requests each visible connection once by value, in first-seen order and within the project", async () => {
    const projectId: ObjectID = ObjectID.generate();
    const userId: ObjectID = ObjectID.generate();
    const first: ObjectID = ObjectID.generate();
    const second: ObjectID = ObjectID.generate();
    const shared: CloudAccount = account("111111111111", first);
    const payer: CloudAccount = account("222222222222", second);
    payer.providerAccountName = "Finance";
    const copy: CloudAccount = account(
      "333333333333",
      new ObjectID(first.toString()),
    );
    const missing: CloudAccount = account("444444444444");
    const connection: CloudConnection = new CloudConnection();
    connection.id = first;
    connection.config = { roleArn: "arn:aws:iam::222222222222:role/OneUptime" };
    jest
      .spyOn(CloudAccountService, "findBy")
      .mockResolvedValue([shared, payer, copy, missing] as never);
    jest
      .spyOn(CloudConnectionService, "findBy")
      .mockResolvedValue([connection] as never);

    const found: Awaited<ReturnType<typeof CloudCostFocusExport.loadAccounts>> =
      await CloudCostFocusExport.loadAccounts({ projectId, props: { userId } });

    expect(CloudAccountService.findBy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: { projectId },
        props: { userId },
      }),
    );
    expect(CloudConnectionService.findBy).toHaveBeenCalledTimes(1);
    expect(CloudConnectionService.findBy).toHaveBeenCalledWith(
      expect.objectContaining({
        query: { projectId, _id: new Includes([first, second]) },
        limit: LIMIT_PER_PROJECT,
        skip: 0,
        props: { isRoot: true },
      }),
    );
    expect(Array.from(found.keys())).toEqual(
      [shared.id!, payer.id!, copy.id!, missing.id!].map((id: ObjectID) => {
        return id.toString();
      }),
    );
    for (const row of [shared, copy]) {
      expect(found.get(row.id!.toString())).toMatchObject({
        accountId: row.accountId,
        billingAccountId: payer.accountId,
        billingAccountName: "Finance",
      });
    }
    expect(found.get(missing.id!.toString())?.billingAccountId).toBe(
      missing.accountId,
    );
  });

  test("skips the privileged lookup when no visible account names a connection", async () => {
    jest
      .spyOn(CloudAccountService, "findBy")
      .mockResolvedValue([account("123456789012")] as never);
    jest.spyOn(CloudConnectionService, "findBy").mockResolvedValue([] as never);
    await CloudCostFocusExport.loadAccounts({
      projectId: ObjectID.generate(),
      props: { userId: ObjectID.generate() },
    });
    expect(CloudConnectionService.findBy).not.toHaveBeenCalled();
  });
});
