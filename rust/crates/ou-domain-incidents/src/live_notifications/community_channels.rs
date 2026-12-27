use std::collections::BTreeMap;
use std::fmt;
use std::sync::Arc;
use std::time::Duration;

use base64::alphabet;
use base64::engine::{
    general_purpose::STANDARD, DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig,
};
use base64::Engine as _;
use chrono::Utc;
use futures::future::join_all;
use http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use ou_cache::AtomicCacheBackend;
use ou_config::EnvSource;
use ou_crypto::hmac_sha256_bytes;
use ou_http_kit::{
    parse_retry_after, CertificateCheck, PinnedRequest, PinnedRequestError, RetryConfig,
    SsrfPolicy, TlsOptions, Unanswered,
};
use ou_notifications::custom_channel::webhook_ssrf_policy;
use ou_notifications::smtp_egress::SystemResolver;
use ou_notifications::webhook_target::allowed_webhook_target;
use serde::Deserialize;
use serde_json::json;
use sqlx::PgPool;
use url::Url;
use uuid::Uuid;

use super::LoadedPageRow;

const ENV: &str = "ONEUPTIME_COMMUNITY_NOTIFICATION_CHANNELS";
const CLAIM_TTL: Duration = Duration::from_secs(172_800);
const TOTAL_TIMEOUT: Duration = Duration::from_millis(6500);
const WEBHOOK_EVENTS: [&str; 5] = [
    "Incident Created",
    "Alert Created",
    "Alert Episode Created",
    "Incident Episode Created",
    "Test Page",
];

/// Installation-managed Community on-call webhooks, scoped to projects, users and events.
#[derive(Default)]
pub struct CommunityNotificationChannels(BTreeMap<String, Channel>);

impl fmt::Debug for CommunityNotificationChannels {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommunityNotificationChannels")
            .field("count", &self.0.len())
            .finish()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChannelSpec {
    url: String,
    signing_secret: String,
    project_ids: Vec<String>,
    #[serde(default, deserialize_with = "present_user_ids")]
    user_ids: Option<Vec<String>>,
    events: Vec<String>,
}

fn present_user_ids<'de, D>(deserializer: D) -> Result<Option<Vec<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Vec::<String>::deserialize(deserializer).map(Some)
}

struct Channel {
    url: Url,
    signing_key: Vec<u8>,
    projects: Vec<Uuid>,
    users: Option<Vec<Uuid>>,
    events: Vec<String>,
}

impl CommunityNotificationChannels {
    /// Reads the installation setting when `enabled` (Community Edition with billing off).
    /// Invalid settings disable all Community channels and log only the setting name.
    pub fn from_env(env: &EnvSource, enabled: bool) -> Self {
        let Some(raw) = env.get(ENV).filter(|raw| enabled && !raw.is_empty()) else {
            return Self::default();
        };
        Self::parse(raw).unwrap_or_else(|| {
            tracing::error!("{ENV} has an invalid channel configuration.");
            Self::default()
        })
    }

    fn parse(raw: &str) -> Option<Self> {
        let specs: BTreeMap<String, ChannelSpec> = serde_json::from_str(raw).ok()?;
        if specs.len() > 5 {
            return None;
        }
        let channels = specs
            .into_iter()
            .map(|(name, spec)| {
                let mut letters = name.bytes();
                let is_letter_or_digit = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
                if name.len() > 63
                    || !letters.next().is_some_and(is_letter_or_digit)
                    || !letters.all(|b| is_letter_or_digit(b) || b == b'-')
                {
                    return None;
                }
                Some((name, Channel::parse(spec)?))
            })
            .collect::<Option<_>>()?;
        Some(Self(channels))
    }

    /// Whether a configured channel matches the project, recipient and legacy on-call event.
    pub fn has_channel(&self, project_id: Uuid, user_id: Uuid, event: &str) -> bool {
        self.matching(project_id, user_id, event).next().is_some()
    }

    fn matching<'a>(
        &'a self,
        project_id: Uuid,
        user_id: Uuid,
        event: &'a str,
    ) -> impl Iterator<Item = (&'a String, &'a Channel)> {
        self.0.iter().filter(move |(_, channel)| {
            channel.projects.contains(&project_id)
                && channel
                    .users
                    .as_ref()
                    .is_none_or(|users| users.contains(&user_id))
                && channel.events.iter().any(|name| name == event)
        })
    }
}

impl Channel {
    fn parse(spec: ChannelSpec) -> Option<Self> {
        let url = Url::parse(&spec.url).ok()?;
        if url.scheme() != "https"
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
            || !(1..=5).contains(&spec.events.len())
            || !spec
                .events
                .iter()
                .all(|event| WEBHOOK_EVENTS.contains(&event.as_str()))
        {
            return None;
        }
        let users = match spec.user_ids {
            Some(ids) => Some(parse_ids(ids, 1000)?),
            None => None,
        };
        Some(Self {
            url,
            signing_key: decode_secret(&spec.signing_secret)?,
            projects: parse_ids(spec.project_ids, 100)?,
            users,
            events: spec.events,
        })
    }

    fn headers(&self, event_id: &str, timestamp: i64, body: &str) -> Option<HeaderMap> {
        let message = format!("{event_id}.{timestamp}.{body}");
        let digest = hmac_sha256_bytes(&self.signing_key, message.as_bytes());
        let signature = format!("v1,{}", STANDARD.encode(digest));
        let mut headers = HeaderMap::new();
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        headers.insert("webhook-id", HeaderValue::from_str(event_id).ok()?);
        headers.insert(
            "webhook-timestamp",
            HeaderValue::from_str(&timestamp.to_string()).ok()?,
        );
        headers.insert("webhook-signature", HeaderValue::from_str(&signature).ok()?);
        Some(headers)
    }
}

fn parse_ids(ids: Vec<String>, max: usize) -> Option<Vec<Uuid>> {
    if !(1..=max).contains(&ids.len()) {
        return None;
    }
    ids.iter()
        .map(|value| {
            if value.len() != 36 {
                return None;
            }
            Uuid::parse_str(value).ok()
        })
        .collect()
}

fn decode_secret(secret: &str) -> Option<Vec<u8>> {
    const DECODER: GeneralPurpose = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new()
            .with_decode_padding_mode(DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    let secret = secret.trim();
    let encoded = secret.strip_prefix("whsec_").unwrap_or(secret);
    let unpadded = encoded.trim_end_matches('=');
    if encoded.len() > 1024
        || encoded.len() - unpadded.len() > 2
        || !unpadded
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
    {
        return None;
    }
    let key = DECODER.decode(unpadded).ok()?;
    (16..=512).contains(&key.len()).then_some(key)
}

pub(super) struct Delivery {
    channels: CommunityNotificationChannels,
    cache: Arc<dyn AtomicCacheBackend>,
    policy: SsrfPolicy,
}

impl Delivery {
    pub(super) fn from_env(
        env: &EnvSource,
        enabled: bool,
        cache: Arc<dyn AtomicCacheBackend>,
    ) -> Option<Self> {
        let channels = CommunityNotificationChannels::from_env(env, enabled);
        if channels.0.is_empty() {
            return None;
        }
        Some(Self {
            channels,
            cache,
            policy: webhook_ssrf_policy(env),
        })
    }

    pub(super) fn has_channel(&self, page: &LoadedPageRow) -> bool {
        self.channels
            .has_channel(page.project_id, page.user_id, &page.event_type)
    }

    pub(super) async fn send(&self, pool: &PgPool, page: &LoadedPageRow) -> Vec<String> {
        if !self.has_channel(page) || !can_send(pool, page).await {
            return Vec::new();
        }
        let body = payload(page);
        let body = body.as_str();
        let selected = self
            .channels
            .matching(page.project_id, page.user_id, &page.event_type);
        let deliveries = selected.map(|(name, channel)| async move {
            let id = format!("{}-{name}", page.user_on_call_log_id);
            if !claim(self.cache.as_ref(), &id).await {
                return None;
            }
            if tokio::time::timeout(TOTAL_TIMEOUT, post(&self.policy, channel, &id, body))
                .await
                .is_ok_and(|delivered| delivered)
            {
                return Some(name.clone());
            }
            tracing::warn!(
                channel = name,
                webhook_id = id,
                "Community notification channel failed"
            );
            None
        });
        join_all(deliveries).await.into_iter().flatten().collect()
    }
}

async fn claim(cache: &dyn AtomicCacheBackend, id: &str) -> bool {
    let key = format!("community-channel:{id}");
    matches!(
        cache.set_if_absent(&key, "1".into(), CLAIM_TTL).await,
        Ok(true)
    )
}

// A departed recipient, a blocked or missing project, or a failed database read cannot send.
async fn can_send(pool: &PgPool, page: &LoadedPageRow) -> bool {
    sqlx::query_scalar(
        r#"SELECT EXISTS(
               SELECT 1 FROM "Project" p
               JOIN "TeamMember" m ON m."projectId" = p."_id"
               WHERE p."_id" = $1 AND p."deletedAt" IS NULL AND p."isBlocked" IS NOT TRUE
                 AND m."userId" = $2 AND m."hasAcceptedInvitation" = TRUE AND m."deletedAt" IS NULL
           )"#,
    )
    .bind(page.project_id)
    .bind(page.user_id)
    .fetch_one(pool)
    .await
    .unwrap_or(false)
}

fn payload(page: &LoadedPageRow) -> String {
    json!({
        "event": page.event_type,
        "projectId": page.project_id,
        "userId": page.user_id,
        "incidentId": page.incident_id,
        "alertId": page.alert_id,
        "alertEpisodeId": page.alert_episode_id,
        "incidentEpisodeId": page.incident_episode_id,
        "onCallPolicyId": page.policy_id,
        "isTest": page.event_type == "Test Page",
    })
    .to_string()
}

async fn post(policy: &SsrfPolicy, channel: &Channel, id: &str, body: &str) -> bool {
    let Ok((url, resolved_ips)) = allowed_webhook_target(
        policy,
        &SystemResolver,
        "Community notification channel",
        channel.url.as_str(),
    )
    .await
    else {
        return false;
    };
    let Some(headers) = channel.headers(id, Utc::now().timestamp(), body) else {
        return false;
    };
    let request = PinnedRequest {
        method: Method::POST,
        url: url.as_str(),
        resolved_ips,
        headers,
        body: Some(body.as_bytes().to_vec().into()),
        certificate_check: CertificateCheck::of_process(),
        tls_options: TlsOptions::default(),
    };
    let settings = RetryConfig {
        max_attempts: 1,
        request_timeout: Duration::from_millis(2500),
        max_response_bytes: 16_384,
        ..RetryConfig::default()
    };
    let delay = match request.clone().send(policy, &settings).await {
        Ok(response) if retryable_status(response.status) => response
            .headers
            .get(header::RETRY_AFTER)
            .and_then(|header| header.to_str().ok())
            .and_then(|header| parse_retry_after(header, Utc::now(), Duration::from_millis(1500)))
            .map_or(Duration::ZERO, |delay| delay.max(Duration::from_secs(1))),
        Ok(response) => return response.status.is_success(),
        Err(PinnedRequestError::Unanswered { reason }) if retryable_transport(&reason) => {
            Duration::ZERO
        }
        Err(_) => return false,
    };
    tokio::time::sleep(delay).await;
    request
        .send(policy, &settings)
        .await
        .is_ok_and(|response| response.status.is_success())
}

fn retryable_status(status: StatusCode) -> bool {
    status.is_server_error() || matches!(status.as_u16(), 408 | 425 | 429)
}

fn retryable_transport(reason: &Unanswered) -> bool {
    matches!(
        reason,
        Unanswered::Refused(_)
            | Unanswered::Aggregate(_)
            | Unanswered::HungUp
            | Unanswered::Reset
            | Unanswered::Other(_)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ou_http_kit::verify_standard_webhook;
    use serde_json::Value;

    const PROJECT: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";
    const USER: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdef";
    const SECRET: &str = "whsec_MDEyMzQ1Njc4OWFiY2RlZg==";

    fn channel() -> Value {
        json!({
            "url": "https://example.net/hook",
            "signingSecret": SECRET,
            "projectIds": [PROJECT],
            "userIds": [USER],
            "events": ["Incident Created", "Test Page"]
        })
    }

    #[test]
    fn filters_on_project_recipient_and_legacy_event_and_respects_edition(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let raw = json!({"ops-1": channel()}).to_string();
        let env = EnvSource::from_pairs([(ENV, raw.as_str())]);
        let config = CommunityNotificationChannels::from_env(&env, true);
        let project = Uuid::parse_str(PROJECT)?;
        let user = Uuid::parse_str(USER)?;
        assert!(config.has_channel(project, user, "Test Page"));
        assert!(!config.has_channel(project, user, "Alert Created"));
        assert!(!config.has_channel(project, Uuid::nil(), "Test Page"));
        assert!(!config.has_channel(Uuid::nil(), user, "Test Page"));
        assert!(
            !CommunityNotificationChannels::from_env(&env, false).has_channel(
                project,
                user,
                "Test Page"
            )
        );
        Ok(())
    }

    #[test]
    fn refuses_all_channels_if_any_endpoint_or_scope_is_invalid() {
        for (field, invalid) in [
            ("url", json!("http://example.net")),
            ("url", json!("https://user:pass@example.net/hook")),
            ("url", json!("https://example.net/hook#fragment")),
            ("signingSecret", json!("whsec_bad")),
            ("projectIds", json!([])),
            ("userIds", Value::Null),
            ("events", json!(["Test"])),
            ("extra", json!(true)),
        ] {
            let mut malformed = channel();
            malformed[field] = invalid;
            let raw = json!({"valid": channel(), "invalid": malformed}).to_string();
            assert!(CommunityNotificationChannels::parse(&raw).is_none());
        }
    }

    #[tokio::test]
    async fn a_page_can_claim_each_channel_only_once() {
        let cache = ou_cache::LocalCacheBackend::new(10);
        let id = "page-ops";
        let (first, second) = tokio::join!(claim(&cache, id), claim(&cache, id));
        assert_ne!(first, second);
        assert!(claim(&cache, "page-ops-two").await);
        assert!(claim(&cache, "another-page-ops").await);
    }

    #[test]
    fn retries_transient_statuses_without_replaying_permanent_refusals() {
        for status in [408, 425, 429, 500] {
            assert!(StatusCode::from_u16(status).is_ok_and(retryable_status));
        }
        for status in [StatusCode::TEMPORARY_REDIRECT, StatusCode::UNAUTHORIZED] {
            assert!(!retryable_status(status));
        }
    }

    #[test]
    fn signs_the_exact_standard_webhook_body() -> Result<(), Box<dyn std::error::Error>> {
        let config = CommunityNotificationChannels::parse(&json!({"ops-1": channel()}).to_string())
            .ok_or("missing config")?;
        let channel = config.0.get("ops-1").ok_or("missing channel")?;
        let timestamp = 1_800_000_000;
        let id = "test-page-ops-1";
        let body = r#"{"event":"Test Page"}"#;
        let headers = channel
            .headers(id, timestamp, body)
            .ok_or("missing headers")?;
        assert_eq!(headers["webhook-id"], id);
        assert!(verify_standard_webhook(
            SECRET,
            id,
            headers["webhook-timestamp"].to_str()?,
            headers["webhook-signature"].to_str()?,
            body.as_bytes(),
            timestamp,
            300
        ));
        Ok(())
    }
}
