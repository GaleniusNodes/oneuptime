//! Optional audit metadata for self-hosted Community installations.

use std::io::{self, Write};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use chrono::{DateTime, TimeDelta, Utc};
use ou_config::EnvSource;
use ou_db_ch::{format_clickhouse_datetime, ClickHouseClient};
use ou_db_pg::session_audit::{SessionAuditEvent, SessionOwner, SignInFailureAuditEvent};
use ou_db_pg::{find_table, AuditEmitter, AuditEvent, SignInSettingsClearedAudit};
use ou_workers::consumers::audit_log_write::{audit_log_write_job, store_audit_log_entries};
use serde::Serialize;
use serde_json::{json, Value};
use uuid::{uuid, Uuid};

use super::{audit_log_recorder, EnterpriseModule};
use crate::datastores::Datastores;

/// The shared audit table's project ID for Community events without a project.
pub(crate) const COMMUNITY_INSTANCE_AUDIT_PROJECT: Uuid =
    uuid!("00000000-0000-4000-8000-000000000000");
const RETENTION: TimeDelta = TimeDelta::days(30);
const INSERT_TIMEOUT: Duration = Duration::from_secs(5);
const ROWS_PER_INSERT: usize = 100;

#[derive(Debug, Default, PartialEq, Eq)]
struct Settings {
    history: bool,
    stdout: bool,
}

impl Settings {
    fn from_env(env: &EnvSource, enterprise_loaded: bool) -> Self {
        if enterprise_loaded || crate::billing_enabled(env) {
            return Self::default();
        }
        let mut warnings = Vec::new();
        Self {
            history: env.parse_switch(
                "ONEUPTIME_COMMUNITY_AUDIT_HISTORY",
                false,
                true,
                &mut warnings,
            ),
            stdout: env.parse_switch(
                "ONEUPTIME_COMMUNITY_AUDIT_STDOUT",
                false,
                true,
                &mut warnings,
            ),
        }
    }
}

/// Whether the installation's Community audit history is enabled.
pub(crate) fn community_audit_history_enabled(env: &EnvSource, enterprise_loaded: bool) -> bool {
    Settings::from_env(env, enterprise_loaded).history
}

pub(crate) fn recorder(
    env: &EnvSource,
    module: Option<&Arc<dyn EnterpriseModule>>,
    datastores: &Datastores,
) -> Option<Arc<dyn AuditEmitter>> {
    if module.is_some() {
        return audit_log_recorder(module, datastores);
    }
    let settings = Settings::from_env(env, false);
    (settings.history || settings.stdout).then(|| {
        Arc::new(CommunityAuditRecorder {
            history: settings.history.then(|| datastores.clickhouse.clone()),
            stdout: settings.stdout,
        }) as Arc<dyn AuditEmitter>
    })
}

/// The allowlist shared by both sinks. The input events may carry row values, names,
/// provider details and network addresses. Those fields never reach either sink.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CommunityEvent {
    action: &'static str,
    resource_type: &'static str,
    resource_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actor_user_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actor_api_key_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actor_workflow_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    actor_mcp_grant_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    subject_user_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status_page_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    failed_attempts: Option<u64>,
}

impl CommunityEvent {
    fn new(action: &'static str, resource_type: &'static str, resource_id: Uuid) -> Self {
        Self {
            action,
            resource_type,
            resource_id,
            project_id: None,
            actor_user_id: None,
            actor_api_key_id: None,
            actor_workflow_id: None,
            actor_mcp_grant_id: None,
            subject_user_id: None,
            status_page_id: None,
            failed_attempts: None,
        }
    }

    fn from_write(event: &AuditEvent) -> Option<Self> {
        let action = match event.operation.as_str() {
            "create" | "Create" => "Create",
            "update" | "Update" => "Update",
            "delete" | "Delete" => "Delete",
            "download" | "Download" => "Download",
            _ => return None,
        };
        let resource_type = match event.table_name.as_str() {
            // The Analytics API records exception merges written directly to ClickHouse.
            "TelemetryException" => "TelemetryException",
            name => find_table(name)?.table_name,
        };
        let mut entry = Self::new(action, resource_type, parse_id(&event.record_id)?);
        if let Some(project_id) = &event.tenant_id {
            entry.project_id = Some(parse_id(project_id)?);
        }
        entry.actor_user_id = event.user_id.as_deref().and_then(parse_id);
        entry.actor_api_key_id = event.api_key_id().and_then(parse_id);
        entry.actor_workflow_id = event.workflow_id().and_then(parse_id);
        entry.actor_mcp_grant_id = event.mcp_oauth_grant_id().and_then(parse_id);
        (entry.actor_user_id.is_some()
            || entry.actor_api_key_id.is_some()
            || entry.actor_workflow_id.is_some()
            || entry.actor_mcp_grant_id.is_some())
        .then_some(entry)
    }

    fn from_session(event: SessionAuditEvent) -> Self {
        let action = event.action.as_str();
        match event.owner {
            SessionOwner::User { user_id } => {
                let mut entry = Self::new(action, "UserSession", event.session_id);
                entry.subject_user_id = Some(user_id);
                entry
            }
            SessionOwner::StatusPageReader {
                project_id,
                status_page_id,
                ..
            } => {
                let mut entry = Self::new(action, "StatusPagePrivateUserSession", event.session_id);
                entry.project_id = Some(project_id);
                entry.status_page_id = Some(status_page_id);
                entry
            }
        }
    }

    fn from_sign_in_failure(event: SignInFailureAuditEvent) -> Self {
        let mut entry = Self::new("SignInFailed", "User", event.user_id);
        entry.failed_attempts = Some(event.failed_attempts);
        entry
    }

    fn from_sign_in_settings_cleared(event: &SignInSettingsClearedAudit) -> Self {
        let mut entry = Self::new("SignInSettingsCleared", "User", event.user_id);
        entry.actor_user_id = event.cleared_by_user_id;
        entry
    }

    fn history_row(&self, now: DateTime<Utc>) -> Value {
        json!({
            "_id": Uuid::now_v7(),
            "projectId": self.project_id.unwrap_or(COMMUNITY_INSTANCE_AUDIT_PROJECT),
            "resourceType": self.resource_type,
            "resourceId": self.resource_id,
            "action": self.action,
            "userId": self.actor_user_id.or(self.subject_user_id),
            "apiKeyId": self.actor_api_key_id,
            "workflowId": self.actor_workflow_id,
            "mcpOAuthGrantId": self.actor_mcp_grant_id,
            "changes": "[]",
            "retentionDate": format_clickhouse_datetime(now + RETENTION),
        })
    }
}

fn parse_id(text: &str) -> Option<Uuid> {
    Uuid::parse_str(text).ok()
}

#[derive(Serialize)]
struct StdoutLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    version: u8,
    timestamp: &'a str,
    #[serde(flatten)]
    entry: &'a CommunityEvent,
}

fn write_stdout_lines(
    mut writer: impl Write,
    entries: &[CommunityEvent],
    now: DateTime<Utc>,
) -> io::Result<()> {
    let timestamp = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    for entry in entries {
        let line = StdoutLine {
            kind: "galenius.audit",
            version: 1,
            timestamp: &timestamp,
            entry,
        };
        serde_json::to_writer(&mut writer, &line)?;
        writer.write_all(b"\n")?;
    }
    Ok(())
}

struct CommunityAuditRecorder {
    history: Option<ClickHouseClient>,
    stdout: bool,
}

impl CommunityAuditRecorder {
    async fn emit(&self, entries: &[CommunityEvent]) {
        if entries.is_empty() {
            return;
        }
        let now = Utc::now();
        if self.stdout && write_stdout_lines(io::stdout().lock(), entries, now).is_err() {
            tracing::warn!("Failed to write a Community audit event to stdout");
        }
        if let Some(clickhouse) = &self.history {
            for batch in entries.chunks(ROWS_PER_INSERT) {
                let rows: Vec<_> = batch.iter().map(|event| event.history_row(now)).collect();
                let job = audit_log_write_job(&rows);
                let stored = tokio::time::timeout(
                    INSERT_TIMEOUT,
                    store_audit_log_entries(clickhouse, &job.payload, 1),
                )
                .await;
                if !matches!(stored, Ok(Ok(()))) {
                    tracing::warn!(
                        count = batch.len(),
                        "Failed to write Community audit history to ClickHouse"
                    );
                }
            }
        }
    }
}

#[async_trait]
impl AuditEmitter for CommunityAuditRecorder {
    async fn emit_audit(&self, event: AuditEvent) {
        if let Some(entry) = CommunityEvent::from_write(&event) {
            self.emit(&[entry]).await;
        }
    }

    async fn record_session_events(&self, events: Vec<SessionAuditEvent>) {
        let entries: Vec<_> = events
            .into_iter()
            .map(CommunityEvent::from_session)
            .collect();
        self.emit(&entries).await;
    }

    async fn record_sign_in_failures(&self, events: Vec<SignInFailureAuditEvent>) {
        let entries: Vec<_> = events
            .into_iter()
            .map(CommunityEvent::from_sign_in_failure)
            .collect();
        self.emit(&entries).await;
    }

    async fn record_sign_in_settings_cleared(&self, events: &[SignInSettingsClearedAudit]) {
        let entries: Vec<_> = events
            .iter()
            .map(CommunityEvent::from_sign_in_settings_cleared)
            .collect();
        self.emit(&entries).await;
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use ou_db_pg::session_audit::{SessionAuditAction, SignInFailureReason};
    use ou_db_pg::InteractionProps;

    use super::*;

    const USER: Uuid = uuid!("0cefdf75-1840-46da-89da-d361b35b45e7");
    const PROJECT: Uuid = uuid!("84d9cdb9-6d3c-4ae3-aa96-7dae29f60363");
    const RECORD: Uuid = uuid!("3904366a-9264-49e1-9bd8-da43dcfe5d55");
    const API_KEY: Uuid = uuid!("23c115f0-7243-4479-a742-ed4afdc7df11");

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    fn timestamp() -> Result<DateTime<Utc>, &'static str> {
        Utc.with_ymd_and_hms(2026, 12, 1, 0, 0, 0)
            .single()
            .ok_or("invalid audit fixture date")
    }

    fn stdout_events(entries: &[CommunityEvent]) -> Result<Vec<Value>, Box<dyn std::error::Error>> {
        let mut bytes = Vec::new();
        write_stdout_lines(&mut bytes, entries, timestamp()?)?;
        Ok(serde_json::Deserializer::from_slice(&bytes)
            .into_iter()
            .collect::<Result<_, _>>()?)
    }

    #[test]
    fn community_switches_are_independent_exact_and_disabled_on_cloud_or_enterprise() {
        let history = "ONEUPTIME_COMMUNITY_AUDIT_HISTORY";
        let stdout = "ONEUPTIME_COMMUNITY_AUDIT_STDOUT";
        assert_eq!(
            Settings::from_env(&EnvSource::new(), false),
            Settings::default()
        );
        let history_only = EnvSource::from_pairs([(history, "true"), (stdout, "True")]);
        assert_eq!(
            Settings::from_env(&history_only, false),
            Settings {
                history: true,
                stdout: false,
            }
        );
        let stdout_only = EnvSource::from_pairs([(history, " true "), (stdout, "true")]);
        assert_eq!(
            Settings::from_env(&stdout_only, false),
            Settings {
                history: false,
                stdout: true,
            }
        );
        let both = EnvSource::from_pairs([(history, "true"), (stdout, "true")]);
        assert_eq!(
            Settings::from_env(&both, false),
            Settings {
                history: true,
                stdout: true,
            }
        );
        assert!(community_audit_history_enabled(&both, false));
        assert_eq!(Settings::from_env(&both, true), Settings::default());
        let cloud = EnvSource::from_pairs([
            (history, "true"),
            (stdout, "true"),
            ("BILLING_ENABLED", "true"),
            ("ALLOW_BILLING_WITHOUT_ENTERPRISE", "true"),
        ]);
        assert_eq!(Settings::from_env(&cloud, false), Settings::default());
    }

    #[test]
    fn audit_writes_keep_only_record_actor_action_and_expiration() -> TestResult {
        let props = InteractionProps {
            user_id: Some(USER.to_string()),
            api_key_id: Some(API_KEY.to_string()),
            api_key_name: Some("private credential name".to_string()),
            ..InteractionProps::default()
        };
        let event = AuditEvent::made_by(
            &props,
            "Monitor",
            "update",
            &RECORD.to_string(),
            Some(PROJECT.to_string()),
        );
        let entry = CommunityEvent::from_write(&event).ok_or("missing write entry")?;
        assert_eq!(
            stdout_events(std::slice::from_ref(&entry))?,
            vec![json!({
                "type": "galenius.audit",
                "version": 1,
                "timestamp": "2026-12-01T00:00:00.000Z",
                "action": "Update",
                "resourceType": "Monitor",
                "resourceId": RECORD,
                "projectId": PROJECT,
                "actorUserId": USER,
                "actorApiKeyId": API_KEY,
            })]
        );
        let mut row = entry.history_row(timestamp()?);
        let id = row.as_object_mut().and_then(|row| row.remove("_id"));
        let id = id
            .as_ref()
            .and_then(Value::as_str)
            .and_then(parse_id)
            .ok_or("missing audit row id")?;
        assert_eq!(id.get_version_num(), 7);
        assert_eq!(
            row,
            json!({
                "projectId": PROJECT,
                "resourceType": "Monitor",
                "resourceId": RECORD,
                "action": "Update",
                "userId": USER,
                "apiKeyId": API_KEY,
                "workflowId": null,
                "mcpOAuthGrantId": null,
                "changes": "[]",
                "retentionDate": "2026-12-31 00:00:00",
            })
        );
        Ok(())
    }

    #[test]
    fn audit_drops_unattributed_writes_and_invalid_scope() {
        let mut event = AuditEvent::made_by(
            &InteractionProps::default(),
            "Monitor",
            "delete",
            &RECORD.to_string(),
            None,
        );
        assert!(CommunityEvent::from_write(&event).is_none());
        event.user_id = Some(USER.to_string());
        assert!(CommunityEvent::from_write(&event).is_some());
        event.tenant_id = Some("invalid project id".to_string());
        assert!(CommunityEvent::from_write(&event).is_none());
        event.tenant_id = None;
        event.table_name = "unexpected resource type".to_string();
        assert!(CommunityEvent::from_write(&event).is_none());
    }

    #[test]
    fn session_events_distinguish_instance_and_status_page_scope() -> TestResult {
        let mut session = SessionAuditEvent::new(
            SessionAuditAction::SignIn,
            RECORD,
            SessionOwner::User { user_id: USER },
        );
        session.device = Some("private device".to_string());
        session.ip_address = Some("203.0.113.1".to_string());
        session.sso_provider = Some("private SSO provider".to_string());
        let status_page = SessionAuditEvent::new(
            SessionAuditAction::SignOut,
            RECORD,
            SessionOwner::StatusPageReader {
                project_id: PROJECT,
                status_page_id: API_KEY,
                email: Some("private@example.test".to_string()),
            },
        );
        let entries = [
            CommunityEvent::from_session(session),
            CommunityEvent::from_session(status_page),
        ];
        assert_eq!(
            stdout_events(&entries)?,
            vec![
                json!({
                    "type": "galenius.audit",
                    "version": 1,
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "action": "SignIn",
                    "resourceType": "UserSession",
                    "resourceId": RECORD,
                    "subjectUserId": USER,
                }),
                json!({
                    "type": "galenius.audit",
                    "version": 1,
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "action": "SignOut",
                    "resourceType": "StatusPagePrivateUserSession",
                    "resourceId": RECORD,
                    "projectId": PROJECT,
                    "statusPageId": API_KEY,
                }),
            ]
        );
        let instance = entries[0].history_row(timestamp()?);
        assert_eq!(
            instance["projectId"],
            json!(COMMUNITY_INSTANCE_AUDIT_PROJECT)
        );
        assert_eq!(instance["userId"], json!(USER));
        let status_page = entries[1].history_row(timestamp()?);
        assert_eq!(status_page["projectId"], json!(PROJECT));
        assert_eq!(status_page["userId"], Value::Null);
        assert!(status_page.get("userEmail").is_none());
        Ok(())
    }

    #[test]
    fn failed_sign_in_and_settings_reset_keep_only_safe_facts() -> TestResult {
        let failure = CommunityEvent::from_sign_in_failure(SignInFailureAuditEvent {
            user_id: USER,
            attempt_id: RECORD,
            reason: SignInFailureReason::WrongPassword,
            sign_in_method: Some("private sign-in method".to_string()),
            sso_provider: None,
            sso_project_id: None,
            device: None,
            ip_address: Some("203.0.113.1".to_string()),
            location: None,
            failed_attempts: 3,
            first_failed_at: None,
        });
        let reset = CommunityEvent::from_sign_in_settings_cleared(&SignInSettingsClearedAudit {
            user_id: USER,
            cleared_by_user_id: Some(API_KEY),
            changes: vec![json!({"oldValue": "private value"})],
        });
        let entries = [failure, reset];
        assert_eq!(
            stdout_events(&entries)?,
            vec![
                json!({
                    "type": "galenius.audit",
                    "version": 1,
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "action": "SignInFailed",
                    "resourceType": "User",
                    "resourceId": USER,
                    "failedAttempts": 3,
                }),
                json!({
                    "type": "galenius.audit",
                    "version": 1,
                    "timestamp": "2026-12-01T00:00:00.000Z",
                    "action": "SignInSettingsCleared",
                    "resourceType": "User",
                    "resourceId": USER,
                    "actorUserId": API_KEY,
                }),
            ]
        );
        let reset = entries[1].history_row(timestamp()?);
        assert_eq!(reset["changes"], "[]");
        assert_eq!(reset["userId"], json!(API_KEY));
        Ok(())
    }
}
