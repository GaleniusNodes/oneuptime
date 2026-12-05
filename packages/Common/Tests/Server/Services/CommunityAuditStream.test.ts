import { afterEach, describe, expect, jest, test } from "@jest/globals";
import Monitor from "../../../Models/DatabaseModels/Monitor";
import AuditLogService from "../../../Server/Services/AuditLogService";
import AuditLogAction from "../../../Types/AuditLog/AuditLogAction";
import { JSONObject } from "../../../Types/JSON";
import ObjectID from "../../../Types/ObjectID";
import {
  installFakeEnterpriseModule,
  uninstallEnterpriseModule,
} from "../Enterprise/FakeEnterpriseModule";

const KEY: string = "ONEUPTIME_COMMUNITY_AUDIT_STDOUT";
const original: string | undefined = process.env[KEY];

function collect(): Array<JSONObject> {
  const events: Array<JSONObject> = [];

  jest
    .spyOn(process.stdout, "write")
    .mockImplementation(
      (
        chunk: Uint8Array | string,
        encodingOrCallback?: string | ((error?: Error | null) => void),
        callback?: (error?: Error | null) => void,
      ): boolean => {
        events.push(
          ...String(chunk)
            .trim()
            .split("\n")
            .map((line: string): JSONObject => {
              return JSON.parse(line) as JSONObject;
            }),
        );
        const done: ((error?: Error | null) => void) | undefined =
          typeof encodingOrCallback === "function"
            ? encodingOrCallback
            : callback;
        done?.();
        return true;
      },
    );

  return events;
}

afterEach(() => {
  jest.restoreAllMocks();
  uninstallEnterpriseModule();
  if (original === undefined) {
    delete process.env[KEY];
  } else {
    process.env[KEY] = original;
  }
});

describe("Community audit stream", () => {
  test("is opt-in and defers to the Enterprise module", () => {
    delete process.env[KEY];
    expect(AuditLogService.hasRecorder()).toBe(false);

    process.env[KEY] = "true";
    expect(AuditLogService.hasRecorder()).toBe(true);

    installFakeEnterpriseModule({ auditLogRecorder: null });
    expect(AuditLogService.hasRecorder()).toBe(false);
  });

  test("records the actor and record but excludes update field contents", async () => {
    process.env[KEY] = "true";
    const events: Array<JSONObject> = collect();
    const monitor: Monitor = new Monitor();
    const itemId: ObjectID = ObjectID.generate();
    const projectId: ObjectID = ObjectID.generate();
    const apiKeyId: ObjectID = ObjectID.generate();

    await AuditLogService.recordUpdate({
      model: monitor,
      before: monitor,
      itemId,
      updatedFields: { secret: "sensitive update" },
      props: { tenantId: projectId, apiKeyId },
    });

    expect(events).toEqual([
      {
        type: "galenius.audit",
        version: 1,
        timestamp: expect.any(String),
        action: AuditLogAction.Update,
        resourceType: "Monitor",
        resourceId: itemId.toString(),
        projectId: projectId.toString(),
        actorApiKeyId: apiKeyId.toString(),
      },
    ]);
  });

  test("records sign-in activity without the IP or device details", async () => {
    process.env[KEY] = "true";
    const events: Array<JSONObject> = collect();
    const userId: ObjectID = ObjectID.generate();
    const sessionId: ObjectID = ObjectID.generate();

    await AuditLogService.recordSessionEvents([
      {
        action: AuditLogAction.SignIn,
        userId,
        sessionId,
        ipAddress: "203.0.113.1",
        device: "Test device",
      },
    ]);

    expect(events).toEqual([
      {
        type: "galenius.audit",
        version: 1,
        timestamp: expect.any(String),
        action: AuditLogAction.SignIn,
        resourceType: "UserSession",
        resourceId: sessionId.toString(),
        subjectUserId: userId.toString(),
      },
    ]);
  });
});
