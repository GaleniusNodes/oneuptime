import { z } from "zod";
import Team from "Common/Models/DatabaseModels/Team";
import DatabaseCommonInteractionProps from "Common/Types/BaseDatabase/DatabaseCommonInteractionProps";
import TeamMember from "Common/Models/DatabaseModels/TeamMember";
import UserNotificationRule from "Common/Models/DatabaseModels/UserNotificationRule";
import GlobalConfigService from "Common/Server/Services/GlobalConfigService";
import OnCallReadinessService, {
  ReadinessCoverageCell,
  ReadinessMethod,
  ReadinessMethodType,
  UserReadiness,
} from "Common/Server/Services/OnCallReadinessService";
import ProjectService from "Common/Server/Services/ProjectService";
import TeamMemberService from "Common/Server/Services/TeamMemberService";
import TeamService from "Common/Server/Services/TeamService";
import UserNotificationRuleService from "Common/Server/Services/UserNotificationRuleService";
import { hasCommunityNotificationChannel } from "Common/Server/Utils/Notification/CommunityNotificationChannels";
import Includes from "Common/Types/BaseDatabase/Includes";
import SortOrder from "Common/Types/BaseDatabase/SortOrder";
import BadDataException from "Common/Types/Exception/BadDataException";
import NotFoundException from "Common/Types/Exception/NotFoundException";
import { JSONObject } from "Common/Types/JSON";
import NotificationRuleType from "Common/Types/NotificationRule/NotificationRuleType";
import ObjectID from "Common/Types/ObjectID";
import ComplianceNotificationChannel from "Common/Types/Team/ComplianceNotificationChannel";
import {
  COMPLIANCE_RULE_DEFINITIONS,
  ComplianceRuleDefinition,
  ComplianceSeverityKind,
} from "Common/Types/Team/ComplianceRule";
import ComplianceRuleType from "Common/Types/Team/ComplianceRuleType";
import UserNotificationEventType from "Common/Types/UserNotification/UserNotificationEventType";

const ENV: string = "ONEUPTIME_COMMUNITY_TEAM_COMPLIANCE";
const uuid: z.ZodString = z.string().refine(ObjectID.isValidUUID);
// eslint-disable-next-line @typescript-eslint/typedef -- Use the inferred rule type including defaults.
const policy = z.record(
  uuid,
  z
    .array(
      z.strictObject({
        type: z.enum(ComplianceRuleType),
        severityIds: z.array(uuid).max(100).default([]),
        channels: z
          .array(z.enum(ComplianceNotificationChannel))
          .max(10)
          .default([]),
      }),
    )
    .min(1)
    .max(32),
);

type Rule = z.infer<typeof policy>[string][number];
type MethodColumn = keyof Pick<
  UserNotificationRule,
  | "userCallId"
  | "userSmsId"
  | "userPushId"
  | "userEmailId"
  | "userWhatsAppId"
  | "userTelegramId"
  | "userSlackId"
  | "userMicrosoftTeamsId"
  | "userMattermostId"
  | "userWebhookId"
>;

interface ChannelMethod {
  channel: ComplianceNotificationChannel;
  method: ReadinessMethodType;
  column: MethodColumn;
}

const CHANNELS: ReadonlyArray<ChannelMethod> = [
  {
    channel: ComplianceNotificationChannel.Call,
    method: ReadinessMethodType.Call,
    column: "userCallId",
  },
  {
    channel: ComplianceNotificationChannel.SMS,
    method: ReadinessMethodType.SMS,
    column: "userSmsId",
  },
  {
    channel: ComplianceNotificationChannel.Push,
    method: ReadinessMethodType.Push,
    column: "userPushId",
  },
  {
    channel: ComplianceNotificationChannel.Email,
    method: ReadinessMethodType.Email,
    column: "userEmailId",
  },
  {
    channel: ComplianceNotificationChannel.WhatsApp,
    method: ReadinessMethodType.WhatsApp,
    column: "userWhatsAppId",
  },
  {
    channel: ComplianceNotificationChannel.Telegram,
    method: ReadinessMethodType.Telegram,
    column: "userTelegramId",
  },
  {
    channel: ComplianceNotificationChannel.Slack,
    method: ReadinessMethodType.Slack,
    column: "userSlackId",
  },
  {
    channel: ComplianceNotificationChannel.MicrosoftTeams,
    method: ReadinessMethodType.MicrosoftTeams,
    column: "userMicrosoftTeamsId",
  },
  {
    channel: ComplianceNotificationChannel.Mattermost,
    method: ReadinessMethodType.Mattermost,
    column: "userMattermostId",
  },
  {
    channel: ComplianceNotificationChannel.Webhook,
    method: ReadinessMethodType.Webhook,
    column: "userWebhookId",
  },
];

const PAGING_EVENTS: ReadonlyArray<
  [NotificationRuleType, UserNotificationEventType]
> = [
  [
    NotificationRuleType.ON_CALL_EXECUTED_INCIDENT,
    UserNotificationEventType.IncidentCreated,
  ],
  [
    NotificationRuleType.ON_CALL_EXECUTED_ALERT,
    UserNotificationEventType.AlertCreated,
  ],
  [
    NotificationRuleType.ON_CALL_EXECUTED_INCIDENT_EPISODE,
    UserNotificationEventType.IncidentEpisodeCreated,
  ],
  [
    NotificationRuleType.ON_CALL_EXECUTED_ALERT_EPISODE,
    UserNotificationEventType.AlertEpisodeCreated,
  ],
];

function getRules(teamId: string): Array<Rule> {
  const raw: string | undefined = process.env[ENV];
  if (!raw) {
    throw new NotFoundException("Team compliance policies are disabled.");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new BadDataException("The team compliance policy is not valid JSON.");
  }
  const result: z.ZodSafeParseResult<Record<string, Array<Rule>>> =
    policy.safeParse(decoded);
  if (!result.success) {
    throw new BadDataException("The team compliance policy is invalid.");
  }
  const rules: Array<Rule> | undefined = result.data[teamId];
  if (!rules) {
    throw new NotFoundException("There is no policy for this team.");
  }
  return rules;
}

export function evaluateTeamRule(
  rule: Rule,
  member: UserReadiness,
  notificationRules: ReadonlyArray<UserNotificationRule>,
  disabled: ReadonlySet<ComplianceNotificationChannel>,
  community?: {
    events: ReadonlySet<NotificationRuleType>;
    allowsFallback: boolean;
  },
): Array<JSONObject> {
  const definition: ComplianceRuleDefinition | undefined =
    COMPLIANCE_RULE_DEFINITIONS.find(
      (entry: ComplianceRuleDefinition): boolean => {
        return entry.ruleType === rule.type;
      },
    );
  if (!definition) {
    return [{ reason: "unknownRule" }];
  }

  const verified: Set<string> = new Set(
    member.methods
      .filter((method: ReadinessMethod): boolean => {
        return method.isVerified;
      })
      .map((method: ReadinessMethod): string => {
        return method.methodType;
      }),
  );
  if (definition.methodChannel) {
    const method: ChannelMethod | undefined = CHANNELS.find(
      (entry: ChannelMethod): boolean => {
        return entry.channel === definition.methodChannel;
      },
    );
    if (!method || !verified.has(method.method)) {
      return [
        { reason: "missingVerifiedMethod", channel: definition.methodChannel },
      ];
    }
    return [];
  }

  const usableIds: Set<string> = new Set(
    member.methods
      .filter((method: ReadinessMethod): boolean => {
        return method.isVerified || method.isUsableUnverified === true;
      })
      .map((method: ReadinessMethod): string => {
        return method.methodId.toString();
      }),
  );
  const configured: Set<string> = new Set(rule.severityIds);
  const severityIds: Array<string> = member.coverage
    .filter((cell: ReadinessCoverageCell): boolean => {
      return cell.ruleType === definition.notificationRuleType;
    })
    .flatMap((cell: ReadinessCoverageCell): Array<string> => {
      return cell.severityId ? [cell.severityId.toString()] : [];
    });
  const failures: Array<JSONObject> = [];
  for (const severityId of configured.size ? configured : severityIds) {
    if (!severityIds.includes(severityId)) {
      failures.push({ severityId, reason: "severityUnavailable" });
      continue;
    }
    const assigned: Array<UserNotificationRule> = notificationRules.filter(
      (row: UserNotificationRule): boolean => {
        return (
          row.ruleType === definition.notificationRuleType &&
          (definition.severityKind === ComplianceSeverityKind.Incident
            ? row.incidentSeverityId
            : row.alertSeverityId
          )?.toString() === severityId
        );
      },
    );
    if (
      assigned.some((row: UserNotificationRule): boolean => {
        return row.isOptOut === true;
      })
    ) {
      failures.push({ severityId, reason: "optedOut" });
      continue;
    }
    const covered: Set<ComplianceNotificationChannel> = new Set();
    for (const entry of CHANNELS) {
      if (
        !disabled.has(entry.channel) &&
        assigned.some((row: UserNotificationRule): boolean => {
          return usableIds.has(row[entry.column]?.toString() || "");
        })
      ) {
        covered.add(entry.channel);
      }
    }
    const customConfigured: boolean = Boolean(
      definition.notificationRuleType &&
        community?.events.has(definition.notificationRuleType),
    );
    if (customConfigured && (community?.allowsFallback || covered.size > 0)) {
      covered.add(ComplianceNotificationChannel.CustomChannel);
    }
    if (rule.channels.length === 0 && covered.size === 0) {
      failures.push({ severityId, reason: "missingPagingRule" });
    }
    for (const channel of rule.channels) {
      if (!covered.has(channel)) {
        failures.push({
          severityId,
          channel,
          reason:
            disabled.has(channel) ||
            (channel === ComplianceNotificationChannel.CustomChannel &&
              !customConfigured)
              ? "channelUnavailable"
              : "missingPagingRule",
        });
      }
    }
  }
  return failures;
}

export async function getTeamCompliance(
  teamId: string,
  offset: number,
): Promise<JSONObject> {
  const rules: Array<Rule> = getRules(teamId);
  const root: DatabaseCommonInteractionProps = { isRoot: true };
  const team: Team | null = await TeamService.findOneById({
    id: new ObjectID(teamId),
    select: { _id: true, name: true, projectId: true },
    props: root,
  });
  if (!team?.projectId) {
    throw new NotFoundException("Team not found.");
  }
  const projectId: ObjectID = team.projectId;
  const roster: Array<TeamMember> = await TeamMemberService.findAllBy({
    query: {
      projectId,
      teamId: new ObjectID(teamId),
      hasAcceptedInvitation: true,
    },
    select: { userId: true },
    props: root,
    sort: { _id: SortOrder.Ascending },
    skip: offset,
    limit: 101,
  });
  const ids: Array<ObjectID> = roster
    .slice(0, 100)
    .flatMap((row: TeamMember): Array<ObjectID> => {
      return row.userId ? [row.userId] : [];
    });
  if (ids.length === 0) {
    return { teamId, teamName: team.name || "", members: [], nextOffset: null };
  }
  const [members, assignments, project, pushDisabled] = await Promise.all([
    OnCallReadinessService.getReadinessForUsers(ids, projectId),
    UserNotificationRuleService.findAllBy({
      query: { projectId, userId: new Includes(ids) },
      select: {
        userId: true,
        ruleType: true,
        isOptOut: true,
        incidentSeverityId: true,
        alertSeverityId: true,
        userCallId: true,
        userSmsId: true,
        userPushId: true,
        userEmailId: true,
        userWhatsAppId: true,
        userTelegramId: true,
        userSlackId: true,
        userMicrosoftTeamsId: true,
        userMattermostId: true,
        userWebhookId: true,
      },
      props: root,
      sort: { _id: SortOrder.Ascending },
    }),
    ProjectService.findOneById({
      id: projectId,
      props: root,
      select: {
        enableCallNotifications: true,
        enableSmsNotifications: true,
        enableWhatsAppNotifications: true,
        enableTelegramNotifications: true,
        disableOnCallNotificationFallback: true,
      },
    }),
    GlobalConfigService.getPushNotificationsTurnedOff(),
  ]);
  const enabled: Array<[ComplianceNotificationChannel, boolean | undefined]> = [
    [
      ComplianceNotificationChannel.Call,
      Boolean(project?.enableCallNotifications),
    ],
    [
      ComplianceNotificationChannel.SMS,
      Boolean(project?.enableSmsNotifications),
    ],
    [
      ComplianceNotificationChannel.WhatsApp,
      Boolean(project?.enableWhatsAppNotifications),
    ],
    [
      ComplianceNotificationChannel.Telegram,
      Boolean(project?.enableTelegramNotifications),
    ],
    [ComplianceNotificationChannel.Push, !pushDisabled],
  ];
  const disabled: Set<ComplianceNotificationChannel> = new Set(
    enabled
      .filter(
        ([, available]: [
          ComplianceNotificationChannel,
          boolean | undefined,
        ]): boolean => {
          return !available;
        },
      )
      .map(
        ([channel]: [
          ComplianceNotificationChannel,
          boolean | undefined,
        ]): ComplianceNotificationChannel => {
          return channel;
        },
      ),
  );
  return {
    teamId,
    teamName: team.name || "",
    evaluatedAt: new Date().toISOString(),
    nextOffset: roster.length === 101 ? offset + 100 : null,
    members: members.map((member: UserReadiness): JSONObject => {
      const userId: string = member.userId.toString();
      const userRules: Array<UserNotificationRule> = assignments.filter(
        (row: UserNotificationRule): boolean => {
          return row.userId?.toString() === userId;
        },
      );
      const communityEvents: Set<NotificationRuleType> = new Set(
        PAGING_EVENTS.filter(
          ([, event]: [
            NotificationRuleType,
            UserNotificationEventType,
          ]): boolean => {
            return hasCommunityNotificationChannel(
              projectId,
              member.userId,
              event,
            );
          },
        ).map(
          ([type]: [
            NotificationRuleType,
            UserNotificationEventType,
          ]): NotificationRuleType => {
            return type;
          },
        ),
      );
      const failures: Array<JSONObject> = rules.flatMap(
        (rule: Rule): Array<JSONObject> => {
          return evaluateTeamRule(rule, member, userRules, disabled, {
            events: communityEvents,
            allowsFallback:
              project?.disableOnCallNotificationFallback === false,
          }).map((failure: JSONObject): JSONObject => {
            return {
              rule: rule.type,
              ...failure,
            };
          });
        },
      );
      return {
        userId,
        name: member.userName,
        isCompliant: failures.length === 0,
        failures,
      };
    }),
  };
}
