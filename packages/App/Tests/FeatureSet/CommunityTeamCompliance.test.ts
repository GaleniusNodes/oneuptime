import { describe, expect, test } from "@jest/globals";
import UserNotificationRule from "Common/Models/DatabaseModels/UserNotificationRule";
import NotificationRuleType from "Common/Types/NotificationRule/NotificationRuleType";
import ObjectID from "Common/Types/ObjectID";
import {
  ReadinessMethodType,
  ReadinessStatus,
  UserReadiness,
} from "Common/Types/OnCallDutyPolicy/OnCallReadiness";
import ComplianceNotificationChannel from "Common/Types/Team/ComplianceNotificationChannel";
import ComplianceRuleType from "Common/Types/Team/ComplianceRuleType";
import { evaluateTeamRule } from "../../API/CommunityTeamCompliance";

const ruleType: NotificationRuleType =
  NotificationRuleType.ON_CALL_EXECUTED_INCIDENT;
const emailId: ObjectID = ObjectID.generate();
const severityId: ObjectID = ObjectID.generate();
const emailChannel: ComplianceNotificationChannel =
  ComplianceNotificationChannel.Email;
const pagingRule: Parameters<typeof evaluateTeamRule>[0] = {
  type: ComplianceRuleType.HasIncidentOnCallRules,
  severityIds: [],
  channels: [emailChannel],
};

function member(): UserReadiness {
  return {
    userId: ObjectID.generate(),
    userName: "Responder",
    userEmail: "responder@example.com",
    status: ReadinessStatus.Ready,
    reasons: [],
    teams: [],
    reachedVia: [],
    methods: [
      {
        methodId: emailId,
        methodType: ReadinessMethodType.Email,
        maskedIdentifier: "•••",
        isVerified: true,
      },
    ],
    coverage: [{ ruleType, severityId, hasRule: true, isOptOut: false }],
  };
}

function assignment(): UserNotificationRule {
  const row: UserNotificationRule = new UserNotificationRule();
  row.ruleType = ruleType;
  row.incidentSeverityId = severityId;
  row.userEmailId = emailId;
  return row;
}

describe("Community team compliance", () => {
  test("requires a rule tied to the responder's verified method", () => {
    expect(
      evaluateTeamRule(pagingRule, member(), [assignment()], new Set()),
    ).toEqual([]);
    expect(evaluateTeamRule(pagingRule, member(), [], new Set())).toEqual([
      {
        severityId: severityId.toString(),
        reason: "missingPagingRule",
        channel: emailChannel,
      },
    ]);
  });

  test("reports opt-outs, unavailable severities and disabled channels", () => {
    const optedOut: UserNotificationRule = assignment();
    optedOut.isOptOut = true;
    expect(
      evaluateTeamRule(pagingRule, member(), [optedOut], new Set()),
    ).toEqual([{ severityId: severityId.toString(), reason: "optedOut" }]);
    const missing: string = ObjectID.generate().toString();
    expect(
      evaluateTeamRule(
        { ...pagingRule, severityIds: [missing] },
        member(),
        [],
        new Set(),
      ),
    ).toEqual([{ severityId: missing, reason: "severityUnavailable" }]);
    expect(
      evaluateTeamRule(
        pagingRule,
        member(),
        [assignment()],
        new Set([emailChannel]),
      ),
    ).toEqual([
      {
        severityId: severityId.toString(),
        reason: "channelUnavailable",
        channel: emailChannel,
      },
    ]);
  });

  test("checks a project channel only for events it can deliver", () => {
    const rule: Parameters<typeof evaluateTeamRule>[0] = {
      ...pagingRule,
      channels: [ComplianceNotificationChannel.CustomChannel],
    };
    expect(
      evaluateTeamRule(rule, member(), [], new Set(), {
        events: new Set([ruleType]),
        allowsFallback: true,
      }),
    ).toEqual([]);
    expect(
      evaluateTeamRule(rule, member(), [], new Set(), {
        events: new Set([ruleType]),
        allowsFallback: false,
      }),
    ).toEqual([
      {
        severityId: severityId.toString(),
        reason: "missingPagingRule",
        channel: ComplianceNotificationChannel.CustomChannel,
      },
    ]);
  });
});
