use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{SecondsFormat, Utc};
use ou_config::each_once;
use ou_db_pg::list_order::in_list_order;
use ou_domain_incidents::live_notifications::CommunityNotificationChannels;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::{object_id, process_setting, read_policy, setting};

const ENV: &str = "ONEUPTIME_COMMUNITY_TEAM_COMPLIANCE";
const CHANNEL_ENV: &str = "ONEUPTIME_COMMUNITY_NOTIFICATION_CHANNELS";
const INVALID_POLICY: &str = "The team compliance policy is invalid.";
const PAGE_SIZE: usize = 100;
const MAX_OFFSET: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
enum Channel {
    Call,
    #[serde(rename = "SMS")]
    Sms,
    Push,
    Email,
    WhatsApp,
    Telegram,
    Slack,
    MicrosoftTeams,
    Mattermost,
    Webhook,
    #[serde(rename = "CustomChannel")]
    Custom,
}

#[derive(Clone, Copy)]
struct MethodChannel {
    channel: Channel,
    rule_name: &'static str,
    table: &'static str,
    assignment_column: &'static str,
}

const METHODS: [MethodChannel; 10] = [
    MethodChannel {
        channel: Channel::Call,
        rule_name: "HasNotificationCallMethod",
        table: "UserCall",
        assignment_column: "userCallId",
    },
    MethodChannel {
        channel: Channel::Sms,
        rule_name: "HasNotificationSMSMethod",
        table: "UserSMS",
        assignment_column: "userSmsId",
    },
    MethodChannel {
        channel: Channel::Push,
        rule_name: "HasNotificationPushMethod",
        table: "UserPush",
        assignment_column: "userPushId",
    },
    MethodChannel {
        channel: Channel::Email,
        rule_name: "HasNotificationEmailMethod",
        table: "UserEmail",
        assignment_column: "userEmailId",
    },
    MethodChannel {
        channel: Channel::WhatsApp,
        rule_name: "HasNotificationWhatsAppMethod",
        table: "UserWhatsApp",
        assignment_column: "userWhatsAppId",
    },
    MethodChannel {
        channel: Channel::Telegram,
        rule_name: "HasNotificationTelegramMethod",
        table: "UserTelegram",
        assignment_column: "userTelegramId",
    },
    MethodChannel {
        channel: Channel::Slack,
        rule_name: "HasNotificationSlackMethod",
        table: "UserSlack",
        assignment_column: "userSlackId",
    },
    MethodChannel {
        channel: Channel::MicrosoftTeams,
        rule_name: "HasNotificationMicrosoftTeamsMethod",
        table: "UserMicrosoftTeams",
        assignment_column: "userMicrosoftTeamsId",
    },
    MethodChannel {
        channel: Channel::Mattermost,
        rule_name: "HasNotificationMattermostMethod",
        table: "UserMattermost",
        assignment_column: "userMattermostId",
    },
    MethodChannel {
        channel: Channel::Webhook,
        rule_name: "HasNotificationWebhookMethod",
        table: "UserWebhook",
        assignment_column: "userWebhookId",
    },
];

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum SeverityKind {
    Incident,
    Alert,
}

#[derive(Clone, Copy, Debug)]
struct PagingKind {
    rule_name: &'static str,
    notification_rule: &'static str,
    event: &'static str,
    severity: SeverityKind,
}

const PAGING: [PagingKind; 4] = [
    PagingKind {
        rule_name: "HasIncidentOnCallRules",
        notification_rule: "When incident on-call policy is executed",
        event: "Incident Created",
        severity: SeverityKind::Incident,
    },
    PagingKind {
        rule_name: "HasAlertOnCallRules",
        notification_rule: "When alert on-call policy is executed",
        event: "Alert Created",
        severity: SeverityKind::Alert,
    },
    PagingKind {
        rule_name: "HasIncidentEpisodeOnCallRules",
        notification_rule: "When incident episode on-call policy is executed",
        event: "Incident Episode Created",
        severity: SeverityKind::Incident,
    },
    PagingKind {
        rule_name: "HasAlertEpisodeOnCallRules",
        notification_rule: "When alert episode on-call policy is executed",
        event: "Alert Episode Created",
        severity: SeverityKind::Alert,
    },
];

#[derive(Clone, Copy, Debug)]
enum Check {
    Method(Channel),
    Paging(PagingKind),
}

fn check_for(name: &str) -> Option<Check> {
    METHODS
        .iter()
        .find(|method| method.rule_name == name)
        .map(|method| Check::Method(method.channel))
        .or_else(|| {
            PAGING
                .iter()
                .find(|kind| kind.rule_name == name)
                .copied()
                .map(Check::Paging)
        })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Rule {
    #[serde(rename = "type")]
    name: String,
    #[serde(default)]
    severity_ids: Vec<String>,
    #[serde(default)]
    channels: Vec<Channel>,
}

fn team_rules(raw: Option<&str>, team_id: Uuid) -> Result<Vec<Rule>, String> {
    let mut policy: BTreeMap<String, Vec<Rule>> = read_policy(
        raw,
        "Team compliance policies are disabled.",
        "The team compliance policy is not valid JSON.",
        INVALID_POLICY,
    )?;
    for (team, rules) in &policy {
        if object_id(team).is_none()
            || !(1..=32).contains(&rules.len())
            || rules.iter().any(|rule| {
                check_for(&rule.name).is_none()
                    || rule.severity_ids.len() > 100
                    || rule.channels.len() > 10
                    || rule.severity_ids.iter().any(|id| object_id(id).is_none())
            })
        {
            return Err(INVALID_POLICY.to_owned());
        }
    }
    policy
        .remove(&team_id.to_string())
        .ok_or_else(|| "There is no policy for this team.".to_owned())
}

#[derive(Debug, Default)]
struct MemberFacts {
    verified: HashSet<Channel>,
    usable: HashSet<(Channel, Uuid)>,
    assignments: HashMap<(&'static str, Uuid), Assignment>,
}

#[derive(Debug, Default)]
struct Assignment {
    opted_out: bool,
    channels: HashSet<Channel>,
}

#[derive(Debug, Default)]
struct DeliverySettings {
    disabled: HashSet<Channel>,
    allow_fallback: bool,
    allow_unverified_admin_phone: bool,
}

#[derive(Debug, Default)]
struct Severities {
    incident: Vec<String>,
    alert: Vec<String>,
}

impl Severities {
    fn of_kind(&self, kind: SeverityKind) -> &[String] {
        match kind {
            SeverityKind::Incident => &self.incident,
            SeverityKind::Alert => &self.alert,
        }
    }
}

fn evaluate_rule(
    rule: &Rule,
    member: &MemberFacts,
    severities: &Severities,
    settings: &DeliverySettings,
    has_custom_channel: impl Fn(&str) -> bool,
) -> Vec<Value> {
    let Some(check) = check_for(&rule.name) else {
        return vec![json!({"rule": rule.name, "reason": "unknownRule"})];
    };
    let paging = match check {
        Check::Method(channel) => {
            if member.verified.contains(&channel) {
                return Vec::new();
            }
            return vec![
                json!({"rule": rule.name, "reason": "missingVerifiedMethod", "channel": channel}),
            ];
        }
        Check::Paging(paging) => paging,
    };

    let available = severities.of_kind(paging.severity);
    let selected = if rule.severity_ids.is_empty() {
        available.iter().collect()
    } else {
        each_once(&rule.severity_ids)
    };
    let mut failures = Vec::new();
    let custom_configured = has_custom_channel(paging.event);
    for severity in selected {
        let Some(id) = object_id(severity).filter(|_| available.contains(severity)) else {
            failures.push(
                json!({"rule": rule.name, "severityId": severity, "reason": "severityUnavailable"}),
            );
            continue;
        };
        let assignment = member.assignments.get(&(paging.notification_rule, id));
        if assignment.is_some_and(|assignment| assignment.opted_out) {
            failures.push(json!({"rule": rule.name, "severityId": severity, "reason": "optedOut"}));
            continue;
        }
        let mut covered: HashSet<_> = assignment
            .iter()
            .flat_map(|assignment| &assignment.channels)
            .copied()
            .filter(|channel| !settings.disabled.contains(channel))
            .collect();
        if custom_configured && (settings.allow_fallback || !covered.is_empty()) {
            covered.insert(Channel::Custom);
        }
        if rule.channels.is_empty() && covered.is_empty() {
            failures.push(
                json!({"rule": rule.name, "severityId": severity, "reason": "missingPagingRule"}),
            );
        }
        for channel in &rule.channels {
            if covered.contains(channel) {
                continue;
            }
            let reason = if settings.disabled.contains(channel)
                || (*channel == Channel::Custom && !custom_configured)
            {
                "channelUnavailable"
            } else {
                "missingPagingRule"
            };
            failures.push(json!({"rule": rule.name, "severityId": severity, "channel": channel, "reason": reason}));
        }
    }
    failures
}

pub(crate) async fn team_compliance_page(
    pool: &PgPool,
    team_id: &str,
    offset: i64,
) -> Result<Value, String> {
    let team_id = object_id(team_id)
        .filter(|_| (0..=MAX_OFFSET).contains(&offset))
        .ok_or("Provide a team UUID and a valid offset.")?;
    let raw = setting(ENV);
    let rules = team_rules(raw.as_deref(), team_id)?;

    // A single snapshot keeps the roster, project switches, and method ownership consistent.
    let mut tx = pool.begin().await.map_err(database_error)?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;
    let team: Option<(Option<Uuid>, String)> = sqlx::query_as(
        r#"SELECT "projectId", COALESCE("name", '') FROM "Team"
           WHERE "_id" = $1 AND "deletedAt" IS NULL"#,
    )
    .bind(team_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(database_error)?;
    let Some((Some(project_id), team_name)) = team else {
        return Err("Team not found.".to_owned());
    };

    let roster: Vec<Option<Uuid>> = sqlx::query_scalar(
        r#"SELECT "userId" FROM "TeamMember"
           WHERE "projectId" = $1 AND "teamId" = $2 AND "hasAcceptedInvitation" IS TRUE
             AND "deletedAt" IS NULL
           ORDER BY "_id" LIMIT 101 OFFSET $3"#,
    )
    .bind(project_id)
    .bind(team_id)
    .bind(offset)
    .fetch_all(&mut *tx)
    .await
    .map_err(database_error)?;
    let user_ids = each_once(roster.iter().take(PAGE_SIZE).flatten().copied());
    if user_ids.is_empty() {
        tx.commit().await.map_err(database_error)?;
        return Ok(
            json!({"teamId": team_id, "teamName": team_name, "members": [], "nextOffset": null}),
        );
    }
    let next_offset = (roster.len() > PAGE_SIZE).then_some(offset + PAGE_SIZE as i64);

    let users: Vec<(Uuid, String)> = sqlx::query_as(
        r#"SELECT "_id", COALESCE(NULLIF("name", ''), NULLIF("email", ''), 'Unknown User') FROM "User"
           WHERE "_id" = ANY($1) AND "deletedAt" IS NULL
           ORDER BY array_position($1, "_id")"#,
    )
    .bind(&user_ids).fetch_all(&mut *tx).await.map_err(database_error)?;
    let settings = delivery_settings(&mut tx, project_id).await?;
    let severities = Severities {
        incident: read_severities(&mut tx, project_id, SeverityKind::Incident).await?,
        alert: read_severities(&mut tx, project_id, SeverityKind::Alert).await?,
    };
    let mut facts = read_methods(&mut tx, project_id, &user_ids, &settings).await?;
    read_assignments(&mut tx, project_id, &user_ids, &mut facts).await?;
    tx.commit().await.map_err(database_error)?;

    // The calling route already limits access to Community Edition with billing off.
    let custom_channels =
        CommunityNotificationChannels::from_env(&process_setting(CHANNEL_ENV), true);
    let members: Vec<Value> = users.into_iter().map(|(user_id, name)| {
        let member = facts.remove(&user_id).unwrap_or_default();
        let failures: Vec<Value> = rules.iter().flat_map(|rule| {
            evaluate_rule(rule, &member, &severities, &settings, |event| {
                custom_channels.has_channel(project_id, user_id, event)
            })
        }).collect();
        json!({"userId": user_id, "name": name, "isCompliant": failures.is_empty(), "failures": failures})
    }).collect();
    Ok(json!({
        "teamId": team_id,
        "teamName": team_name,
        "evaluatedAt": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
        "nextOffset": next_offset,
        "members": members,
    }))
}

fn database_error(_error: sqlx::Error) -> String {
    tracing::warn!("Community team compliance database read failed");
    "The team compliance database operation failed.".to_owned()
}

async fn delivery_settings(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<DeliverySettings, String> {
    let (push_off, unverified_phones): (bool, bool) = sqlx::query_as(
        r#"SELECT COALESCE("disablePushNotifications", false), "allowUnverifiedAdminPhoneNotifications"
           FROM "GlobalConfig" WHERE "_id" = $1 AND "deletedAt" IS NULL"#,
    )
    .bind(Uuid::nil()).fetch_optional(&mut *conn).await.map_err(database_error)?.unwrap_or_default();
    let (call, sms, whatsapp, telegram, allow_fallback): (bool, bool, bool, bool, bool) =
        sqlx::query_as(
            r#"SELECT "enableCallNotifications" IS TRUE, "enableSmsNotifications" IS TRUE,
                  "enableWhatsAppNotifications" IS TRUE, "enableTelegramNotifications" IS TRUE,
                  "disableOnCallNotificationFallback" IS FALSE
           FROM "Project" WHERE "_id" = $1 AND "deletedAt" IS NULL"#,
        )
        .bind(project_id)
        .fetch_optional(conn)
        .await
        .map_err(database_error)?
        .unwrap_or_default();
    let enabled = [
        (Channel::Call, call),
        (Channel::Sms, sms),
        (Channel::WhatsApp, whatsapp),
        (Channel::Telegram, telegram),
        (Channel::Push, !push_off),
    ];
    Ok(DeliverySettings {
        disabled: enabled
            .into_iter()
            .filter_map(|(channel, on)| (!on).then_some(channel))
            .collect(),
        allow_fallback,
        allow_unverified_admin_phone: unverified_phones,
    })
}

async fn read_severities(
    conn: &mut PgConnection,
    project_id: Uuid,
    kind: SeverityKind,
) -> Result<Vec<String>, String> {
    let table = match kind {
        SeverityKind::Incident => "IncidentSeverity",
        SeverityKind::Alert => "AlertSeverity",
    };
    let order = in_list_order(table);
    let query = format!(
        r#"SELECT "_id" FROM "{table}" WHERE "projectId" = $1 AND "deletedAt" IS NULL ORDER BY {order}"#
    );
    let ids: Vec<Uuid> = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
        .bind(project_id)
        .fetch_all(conn)
        .await
        .map_err(database_error)?;
    Ok(ids.into_iter().map(|id| id.to_string()).collect())
}

async fn read_methods(
    conn: &mut PgConnection,
    project_id: Uuid,
    users: &[Uuid],
    settings: &DeliverySettings,
) -> Result<HashMap<Uuid, MemberFacts>, String> {
    let query = METHODS.iter().enumerate().map(|(index, method)| {
        let table = method.table;
        let verified = if method.channel == Channel::Webhook { "true" } else { r#"m."isVerified" IS TRUE"# };
        let usable_unverified = if settings.allow_unverified_admin_phone && matches!(method.channel, Channel::Call | Channel::Sms) {
            r#"m."isAddedByAdmin" IS TRUE"#
        } else {
            "false"
        };
        // Only method IDs and verification metadata are read. Addresses and secrets stay in the database.
        format!(r#"SELECT m."userId", m."_id", {index}::int, {verified}, {usable_unverified}
                   FROM "{table}" m WHERE m."projectId" = $1 AND m."userId" = ANY($2) AND m."deletedAt" IS NULL"#)
    }).collect::<Vec<_>>().join(" UNION ALL ");
    let rows: Vec<(Uuid, Uuid, i32, bool, bool)> = sqlx::query_as(sqlx::AssertSqlSafe(query))
        .bind(project_id)
        .bind(users)
        .fetch_all(conn)
        .await
        .map_err(database_error)?;
    let mut facts = HashMap::<_, MemberFacts>::new();
    for (user, method_id, channel_index, verified, usable_unverified) in rows {
        let channel = METHODS[channel_index as usize].channel;
        let member = facts.entry(user).or_default();
        if verified {
            member.verified.insert(channel);
        }
        if verified || usable_unverified {
            member.usable.insert((channel, method_id));
        }
    }
    Ok(facts)
}

async fn read_assignments(
    conn: &mut PgConnection,
    project_id: Uuid,
    users: &[Uuid],
    facts: &mut HashMap<Uuid, MemberFacts>,
) -> Result<(), String> {
    let rule_types = PAGING.map(|kind| kind.notification_rule);
    let columns = METHODS
        .map(|method| format!(r#""{}""#, method.assignment_column))
        .join(", ");
    let query = format!(
        r#"SELECT "userId", "ruleType", "incidentSeverityId", "alertSeverityId", "isOptOut" IS TRUE,
                  ARRAY[{columns}]
           FROM "UserNotificationRule"
           WHERE "projectId" = $1 AND "userId" = ANY($2) AND "ruleType" = ANY($3) AND "deletedAt" IS NULL"#,
    );
    type AssignmentRow = (
        Uuid,
        String,
        Option<Uuid>,
        Option<Uuid>,
        bool,
        Vec<Option<Uuid>>,
    );
    let rows: Vec<AssignmentRow> = sqlx::query_as(sqlx::AssertSqlSafe(query))
        .bind(project_id)
        .bind(users)
        .bind(&rule_types[..])
        .fetch_all(conn)
        .await
        .map_err(database_error)?;
    for (user, rule_type, incident, alert, opted_out, method_ids) in rows {
        let Some(kind) = PAGING
            .iter()
            .find(|kind| kind.notification_rule == rule_type)
        else {
            continue;
        };
        let severity = match kind.severity {
            SeverityKind::Incident => incident,
            SeverityKind::Alert => alert,
        };
        let Some(severity) = severity else {
            continue;
        };
        let member = facts.entry(user).or_default();
        let assignment = member
            .assignments
            .entry((kind.notification_rule, severity))
            .or_default();
        assignment.opted_out |= opted_out;
        assignment
            .channels
            .extend(METHODS.iter().zip(method_ids).filter_map(|(method, id)| {
                id.filter(|id| member.usable.contains(&(method.channel, *id)))
                    .map(|_| method.channel)
            }));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEAM: Uuid = Uuid::from_u128(1);
    const SEVERITY: Uuid = Uuid::from_u128(2);
    const UNKNOWN: Uuid = Uuid::from_u128(3);

    fn incident_rule(channels: Vec<Channel>) -> Rule {
        Rule {
            name: "HasIncidentOnCallRules".to_owned(),
            severity_ids: Vec::new(),
            channels,
        }
    }

    fn incident_severities() -> Severities {
        Severities {
            incident: vec![SEVERITY.to_string()],
            ..Severities::default()
        }
    }

    #[test]
    fn environment_policy_is_strict_and_selected_by_team() -> Result<(), String> {
        let raw =
            json!({ (TEAM.to_string()): [{"type": "HasNotificationEmailMethod"}] }).to_string();
        let rules = team_rules(Some(&raw), TEAM)?;
        assert_eq!(rules.len(), 1);
        assert!(matches!(
            check_for(&rules[0].name),
            Some(Check::Method(Channel::Email))
        ));
        assert_eq!(
            team_rules(Some(&raw), UNKNOWN).err().as_deref(),
            Some("There is no policy for this team.")
        );
        let invalid = json!({
            (TEAM.to_string()): [{"type": "HasNotificationEmailMethod"}],
            (UNKNOWN.to_string()): [{"type": "HasIncidentOnCallRules", "channels": ["Unrecognized private value"]}],
        }).to_string();
        assert_eq!(
            team_rules(Some(&invalid), TEAM).err().as_deref(),
            Some(INVALID_POLICY)
        );
        Ok(())
    }

    #[test]
    fn a_verified_method_rule_does_not_count_an_unverified_admin_phone() {
        let member = MemberFacts {
            usable: [(Channel::Call, UNKNOWN)].into(),
            ..MemberFacts::default()
        };
        let rule = Rule {
            name: "HasNotificationCallMethod".to_owned(),
            severity_ids: vec![],
            channels: vec![],
        };
        let failures = evaluate_rule(
            &rule,
            &member,
            &Severities::default(),
            &DeliverySettings::default(),
            |_| false,
        );
        assert_eq!(
            failures,
            [json!({"rule": rule.name, "reason": "missingVerifiedMethod", "channel": "Call"})]
        );
    }

    #[test]
    fn opt_outs_and_paging_scope_take_precedence_over_a_matching_channel() {
        let rule = Rule {
            severity_ids: vec![
                SEVERITY.to_string(),
                UNKNOWN.to_string(),
                UNKNOWN.to_string(),
            ],
            ..incident_rule(vec![Channel::Email])
        };
        let member = MemberFacts {
            assignments: [(
                (PAGING[0].notification_rule, SEVERITY),
                Assignment {
                    opted_out: true,
                    channels: [Channel::Email].into(),
                },
            )]
            .into(),
            ..MemberFacts::default()
        };
        let failures = evaluate_rule(
            &rule,
            &member,
            &incident_severities(),
            &DeliverySettings::default(),
            |_| true,
        );
        assert_eq!(
            failures,
            [
                json!({"rule": rule.name, "reason": "optedOut", "severityId": SEVERITY}),
                json!({"rule": rule.name, "reason": "severityUnavailable", "severityId": UNKNOWN}),
            ]
        );
    }

    #[test]
    fn custom_channel_keeps_its_policy_and_response_name() -> Result<(), String> {
        let raw = json!({
            (TEAM.to_string()): [{"type": "HasIncidentOnCallRules", "channels": ["CustomChannel"]}]
        })
        .to_string();
        let rules = team_rules(Some(&raw), TEAM)?;
        assert_eq!(rules[0].channels, [Channel::Custom]);
        assert_eq!(json!(rules[0].channels), json!(["CustomChannel"]));
        Ok(())
    }

    #[test]
    fn custom_channel_requires_the_event_and_fallback_or_a_live_paging_assignment() {
        let rule = incident_rule(vec![Channel::Custom]);
        let default = DeliverySettings::default();
        let fallback = DeliverySettings {
            allow_fallback: true,
            ..DeliverySettings::default()
        };
        let disabled = DeliverySettings {
            disabled: [Channel::Call].into(),
            ..DeliverySettings::default()
        };
        let empty = MemberFacts::default();
        let assigned = MemberFacts {
            assignments: [(
                (PAGING[0].notification_rule, SEVERITY),
                Assignment {
                    opted_out: false,
                    channels: [Channel::Call].into(),
                },
            )]
            .into(),
            ..MemberFacts::default()
        };
        let severities = incident_severities();
        let configured = |event: &str| event == "Incident Created";

        assert!(evaluate_rule(&rule, &empty, &severities, &fallback, configured).is_empty());
        assert!(evaluate_rule(&rule, &assigned, &severities, &default, configured).is_empty());
        assert_eq!(
            evaluate_rule(&rule, &assigned, &severities, &disabled, configured)[0]["reason"],
            "missingPagingRule"
        );
        assert_eq!(
            evaluate_rule(&rule, &empty, &severities, &fallback, |event| event
                == "Alert Created")[0]["reason"],
            "channelUnavailable"
        );
    }
}
