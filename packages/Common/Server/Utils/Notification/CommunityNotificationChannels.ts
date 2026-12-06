import { z } from "zod";
import EnterpriseEdition from "../../Enterprise/EnterpriseEdition";
import { IsBillingEnabled } from "../../EnvironmentConfig";
import Redis from "../../Infrastructure/Redis";
import ProjectService from "../../Services/ProjectService";
import type { ExecuteNotificationRuleOptions } from "../../Services/UserNotificationRuleService";
import HTTPResponse from "../../../Types/API/HTTPResponse";
import HTTPErrorResponse from "../../../Types/API/HTTPErrorResponse";
import { JSONObject } from "../../../Types/JSON";
import ObjectID from "../../../Types/ObjectID";
import UserNotificationEventType from "../../../Types/UserNotification/UserNotificationEventType";
import logger from "../Logger";
import SafeWebhookRequest from "../SafeWebhookRequest";
import StandardWebhookSignature from "../Webhook/StandardWebhookSignature";

const ENV: string = "ONEUPTIME_COMMUNITY_NOTIFICATION_CHANNELS";
const uuid: z.ZodString = z.string().refine(ObjectID.isValidUUID);
const endpoint: z.ZodURL = z
  .url({ protocol: /^https$/ })
  .refine((value: string): boolean => {
    const url: URL = new URL(value);
    return !url.username && !url.password && !url.hash;
  });
// eslint-disable-next-line @typescript-eslint/typedef -- Channel is inferred from this schema.
const config = z.record(
  z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  z.strictObject({
    url: endpoint,
    signingSecret: z.string().refine((value: string): boolean => {
      return StandardWebhookSignature.isValidSecret(value);
    }),
    projectIds: z.array(uuid).min(1).max(100),
    userIds: z.array(uuid).min(1).max(1000).optional(),
    events: z.array(z.enum(UserNotificationEventType)).min(1).max(5),
  }),
);

type Channel = z.infer<typeof config>[string];
let channels: Record<string, Channel> | undefined;
let validatedSource: string | undefined;

function readChannels(): Record<string, Channel> {
  const raw: string | undefined = process.env[ENV];
  if (!raw || IsBillingEnabled || EnterpriseEdition.isLoaded()) {
    return {};
  }
  if (raw === validatedSource) {
    return channels || {};
  }
  validatedSource = raw;
  channels = undefined;
  try {
    const result: z.ZodSafeParseResult<Record<string, Channel>> =
      config.safeParse(JSON.parse(raw));
    if (result.success && Object.keys(result.data).length <= 5) {
      channels = result.data;
      return channels;
    }
  } catch {
    // The operator's setting includes a signing secret.
  }
  logger.error(`${ENV} has an invalid channel configuration.`);
  return {};
}

function selectChannels(
  projectId: string,
  recipient: string,
  event: UserNotificationEventType,
): Array<[string, Channel]> {
  return Object.entries(readChannels()).filter(
    ([, channel]: [string, Channel]): boolean => {
      return (
        channel.projectIds.includes(projectId) &&
        (!channel.userIds || channel.userIds.includes(recipient)) &&
        channel.events.includes(event)
      );
    },
  );
}

export function hasCommunityNotificationChannel(
  projectId: ObjectID,
  userId: ObjectID,
  event: UserNotificationEventType,
): boolean {
  return (
    selectChannels(projectId.toString(), userId.toString(), event).length > 0
  );
}

export async function sendCommunityNotifications(
  options: ExecuteNotificationRuleOptions,
  userId: ObjectID,
): Promise<Array<string>> {
  if (options.repeatNumber) {
    return [];
  }
  const projectId: string = options.projectId.toString();
  const recipient: string = userId.toString();
  const selected: Array<[string, Channel]> = selectChannels(
    projectId,
    recipient,
    options.userNotificationEventType,
  );
  if (selected.length === 0) {
    return [];
  }
  const cache: ReturnType<typeof Redis.getClient> = Redis.getClient();
  const canSend: boolean =
    cache !== null &&
    (await ProjectService.isProjectBlocked(options.projectId)
      .then((blocked: boolean): boolean => {
        return !blocked;
      })
      .catch((): boolean => {
        return false;
      }));
  if (!cache || !canSend) {
    return [];
  }

  const results: Array<string | null> = await Promise.all(
    selected.map(
      async ([name, channel]: [string, Channel]): Promise<string | null> => {
        const eventId: string = `${options.userNotificationLogId.toString()}-${name}`;
        const cacheKey: string = `community-channel:${eventId}`;
        const timestamp: string = String(Math.floor(Date.now() / 1000));
        try {
          const claimed: string | null = await cache.set(
            cacheKey,
            "1",
            "EX",
            172800,
            "NX",
          );
          if (!claimed) {
            return null;
          }
          const payload: JSONObject = {
            event: options.userNotificationEventType,
            projectId,
            userId: recipient,
            incidentId: options.triggeredByIncidentId?.toString() || null,
            alertId: options.triggeredByAlertId?.toString() || null,
            alertEpisodeId:
              options.triggeredByAlertEpisodeId?.toString() || null,
            incidentEpisodeId:
              options.triggeredByIncidentEpisodeId?.toString() || null,
            onCallPolicyId: options.onCallPolicyId?.toString() || null,
            isTest:
              options.userNotificationEventType ===
              UserNotificationEventType.TestPage,
          };
          const response: HTTPResponse<JSONObject> | HTTPErrorResponse =
            await SafeWebhookRequest.post(channel.url, payload, {
              headers: {
                "content-type": "application/json",
                "webhook-id": eventId,
                "webhook-timestamp": timestamp,
                "webhook-signature": StandardWebhookSignature.sign({
                  secret: channel.signingSecret,
                  messageId: eventId,
                  timestamp,
                  body: JSON.stringify(payload),
                }),
              },
              maxContentLength: 16384,
              timeout: 2500,
              totalTimeoutInMs: 6500,
              retries: 1,
              retryOnlyOnRetryableErrors: true,
            });
          if (response.statusCode >= 200 && response.statusCode < 300) {
            return name;
          }
        } catch {
          // Do not emit the endpoint URL, body, or credentials in logs.
        }
        logger.warn(
          `Community notification channel ${name} failed for page ${eventId}.`,
        );
        return null;
      },
    ),
  );
  return results.filter((name: string | null): name is string => {
    return name !== null;
  });
}
