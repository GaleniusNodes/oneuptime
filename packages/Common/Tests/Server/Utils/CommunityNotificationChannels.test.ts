import { afterEach, describe, expect, jest, test } from "@jest/globals";
import HTTPResponse from "../../../Types/API/HTTPResponse";
import Headers from "../../../Types/API/Headers";
import { JSONObject } from "../../../Types/JSON";
import ObjectID from "../../../Types/ObjectID";
import UserNotificationEventType from "../../../Types/UserNotification/UserNotificationEventType";
import Redis, { ClientType } from "../../../Server/Infrastructure/Redis";
import ProjectService from "../../../Server/Services/ProjectService";
import { ExecuteNotificationRuleOptions } from "../../../Server/Services/UserNotificationRuleService";
import SafeWebhookRequest from "../../../Server/Utils/SafeWebhookRequest";
import StandardWebhookSignature from "../../../Server/Utils/Webhook/StandardWebhookSignature";
import { sendCommunityNotifications } from "../../../Server/Utils/Notification/CommunityNotificationChannels";

const env: string = "ONEUPTIME_COMMUNITY_NOTIFICATION_CHANNELS";
const original: string | undefined = process.env[env];
const userId: ObjectID = ObjectID.generate();
const projectId: ObjectID = ObjectID.generate();
const secret: string = "whsec_" + Buffer.alloc(32, 7).toString("base64");
const options: ExecuteNotificationRuleOptions = {
  projectId,
  onCallPolicyId: undefined,
  userNotificationLogId: ObjectID.generate(),
  userNotificationEventType: UserNotificationEventType.IncidentCreated,
  triggeredByIncidentId: ObjectID.generate(),
};

function enable(): void {
  process.env[env] = JSON.stringify({
    pager: {
      url: "https://pager.example.com/oneuptime",
      signingSecret: secret,
      projectIds: [projectId.toString()],
      userIds: [userId.toString()],
      events: [UserNotificationEventType.IncidentCreated],
    },
  });
}

afterEach((): void => {
  jest.restoreAllMocks();
  if (original === undefined) {
    delete process.env[env];
  } else {
    process.env[env] = original;
  }
});

describe("Community notification channels", () => {
  test("signs a scoped event and deduplicates sends across workers", async () => {
    enable();
    const claim: jest.Mock<() => Promise<string | null>> = jest
      .fn<() => Promise<string | null>>()
      .mockResolvedValueOnce("OK")
      .mockResolvedValueOnce(null);
    jest
      .spyOn(Redis, "getClient")
      .mockReturnValue({ set: claim } as unknown as ClientType);
    jest.spyOn(ProjectService, "isProjectBlocked").mockResolvedValue(false);
    const response: HTTPResponse<JSONObject> = new HTTPResponse<JSONObject>();
    response.statusCode = 202;
    const post: jest.SpiedFunction<typeof SafeWebhookRequest.post> = jest
      .spyOn(SafeWebhookRequest, "post")
      .mockResolvedValue(response);

    expect(await sendCommunityNotifications(options, userId)).toEqual([
      "pager",
    ]);
    expect(await sendCommunityNotifications(options, userId)).toEqual([]);
    expect(post).toHaveBeenCalledTimes(1);
    const [, body, config] = post.mock.calls[0]!;
    const headers: Headers = config?.headers || {};
    const expected: string = StandardWebhookSignature.sign({
      secret,
      messageId: headers["webhook-id"]!,
      timestamp: headers["webhook-timestamp"]!,
      body: JSON.stringify(body),
    });
    expect(headers["webhook-signature"]).toBe(expected);
    expect(body).toMatchObject({
      projectId: projectId.toString(),
      userId: userId.toString(),
    });
  });

  test("skips other recipients and blocked projects", async () => {
    enable();
    jest.spyOn(Redis, "getClient").mockReturnValue({} as ClientType);
    jest.spyOn(ProjectService, "isProjectBlocked").mockResolvedValue(true);
    const post: jest.SpiedFunction<typeof SafeWebhookRequest.post> = jest.spyOn(
      SafeWebhookRequest,
      "post",
    );

    expect(
      await sendCommunityNotifications(options, ObjectID.generate()),
    ).toEqual([]);
    expect(await sendCommunityNotifications(options, userId)).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });
});
