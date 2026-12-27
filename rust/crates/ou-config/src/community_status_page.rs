//! Operator restrictions for specific status pages on a Community installation.

use crate::{js, EnvSource};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

const SETTING: &str = "ONEUPTIME_COMMUNITY_STATUS_PAGE_POLICIES";
/// The longest a status page reader's session may last by policy.
pub const MAX_READER_SESSION_HOURS: i64 = 24 * 365;
const MAX_EMAIL_DOMAINS: usize = 100;
const MAX_EMAIL_DOMAINS_TEXT_LENGTH: usize = 64 * 1024;

/// Operator restrictions for a single status page.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PagePolicy {
    /// Maximum age of a session, measured from sign-in.
    pub max_reader_session_hours: Option<i64>,
    /// Take email subscriptions to a current private reader's own address only.
    pub private_subscribers_only: bool,
    /// Email addresses must be at one of these domains or a subdomain.
    pub subscriber_email_domains: Vec<String>,
}

impl PagePolicy {
    /// Whether this operator policy takes the email address, including its subdomains.
    pub fn allows_subscriber_email(&self, email: &str) -> bool {
        if self.subscriber_email_domains.is_empty() {
            return true;
        }
        let address = js::trim(email);
        let Some((local, domain)) = address.split_once('@') else {
            return false;
        };
        let domain = domain.to_ascii_lowercase();
        !local.is_empty()
            && !local.contains(|ch| js::is_whitespace(ch) || matches!(ch, ',' | ';'))
            && valid_domain(&domain)
            && self.subscriber_email_domains.iter().any(|allowed| {
                domain
                    .strip_suffix(allowed.as_str())
                    .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('.'))
            })
    }
}

/// Policies read once at startup and shared with status page readers and writers.
#[derive(Clone, Debug, Default)]
pub struct CommunityStatusPagePolicies(Arc<BTreeMap<String, PagePolicy>>);

impl CommunityStatusPagePolicies {
    /// Read and validate policies for Community self-hosting. The edition decision supplies
    /// `enabled`, so a billing or Enterprise installation ignores this setting.
    pub fn from_env(env: &EnvSource, enabled: bool) -> Result<Self, String> {
        let Some(raw) = env
            .get(SETTING)
            .map(js::trim)
            .filter(|v| enabled && !v.is_empty())
        else {
            return Ok(Self::default());
        };
        let value: Value = serde_json::from_str(raw)
            .map_err(|_| format!("{SETTING} must contain a JSON object."))?;
        let invalid = || {
            format!(
                "{SETTING} expects valid page UUIDs, bounded session hours, a boolean for private subscribers, and valid email domains."
            )
        };
        let object = value.as_object().ok_or_else(invalid)?;
        let mut policies = BTreeMap::new();
        for (page_id, settings) in object {
            if !valid_status_page_id(page_id) {
                return Err(invalid());
            }
            let settings = settings.as_object().ok_or_else(invalid)?;
            let policy = parse_page_policy(settings).ok_or_else(invalid)?;
            if policies
                .insert(page_id.to_ascii_lowercase(), policy)
                .is_some()
            {
                return Err(format!("{SETTING} contains duplicate page UUIDs."));
            }
        }
        Ok(Self(Arc::new(policies)))
    }

    /// The restrictions for `page_id`, if configured.
    pub fn get(&self, page_id: &str) -> Option<&PagePolicy> {
        if page_id.bytes().any(|b| b.is_ascii_uppercase()) {
            return self.0.get(&page_id.to_ascii_lowercase());
        }
        self.0.get(page_id)
    }

    /// The configured ceiling, combined with the page's own valid ceiling.
    pub fn effective_reader_session_hours(
        &self,
        page_id: &str,
        stored: Option<i64>,
    ) -> Option<i64> {
        let stored = stored.filter(|hours| (1..=MAX_READER_SESSION_HOURS).contains(hours));
        let configured = self
            .get(page_id)
            .and_then(|policy| policy.max_reader_session_hours);
        stored.into_iter().chain(configured).min()
    }

    /// Whether either the page or its operator limits subscribers to private readers.
    pub fn limits_subscribers_to_private_users(&self, page_id: &str, stored: bool) -> bool {
        stored
            || self
                .get(page_id)
                .is_some_and(|policy| policy.private_subscribers_only)
    }

    /// Subscriber restrictions keyed by normalized page ID for parameterized audience queries.
    pub fn subscriber_settings(&self) -> Value {
        Value::Object(
            self.0
                .iter()
                .filter_map(|(id, policy)| {
                    if !policy.private_subscribers_only
                        && policy.subscriber_email_domains.is_empty()
                    {
                        return None;
                    }
                    Some((
                        id.clone(),
                        serde_json::json!({
                            "privateSubscribersOnly": policy.private_subscribers_only,
                            "subscriberEmailDomains": policy.subscriber_email_domains.join("\n"),
                        }),
                    ))
                })
                .collect(),
        )
    }
}

fn parse_page_policy(settings: &Map<String, Value>) -> Option<PagePolicy> {
    let mut policy = PagePolicy::default();
    for (name, value) in settings {
        match name.as_str() {
            "maxReaderSessionHours" => {
                let hours = value.as_f64()?;
                if hours.fract() != 0.0 || !(1.0..=MAX_READER_SESSION_HOURS as f64).contains(&hours)
                {
                    return None;
                }
                policy.max_reader_session_hours = Some(hours as i64);
            }
            "privateSubscribersOnly" => policy.private_subscribers_only = value.as_bool()?,
            "subscriberEmailDomains" => {
                policy.subscriber_email_domains = parse_domains(value.as_str()?)?;
            }
            _ => return None,
        }
    }
    Some(policy)
}

fn valid_status_page_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, ch)| match index {
            8 | 13 | 18 | 23 => ch == b'-',
            _ => ch.is_ascii_hexdigit(),
        })
}

fn parse_domains(text: &str) -> Option<Vec<String>> {
    if text.encode_utf16().count() > MAX_EMAIL_DOMAINS_TEXT_LENGTH {
        return None;
    }
    let mut seen = HashSet::new();
    let mut domains = Vec::new();
    for entry in text.split(|ch| js::is_whitespace(ch) || matches!(ch, ',' | ';')) {
        let domain = entry.trim_start_matches('@').to_lowercase();
        if domain.is_empty() || seen.contains(&domain) {
            continue;
        }
        if domains.len() == MAX_EMAIL_DOMAINS || !valid_domain(&domain) {
            return None;
        }
        seen.insert(domain.clone());
        domains.push(domain);
    }
    Some(domains)
}

fn valid_domain(domain: &str) -> bool {
    let Some((labels, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    domain.len() <= 253
        && (2..=63).contains(&tld.len())
        && tld.bytes().all(|b| b.is_ascii_alphabetic())
        && labels.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const PAGE: &str = "550e8400-e29b-41d4-a716-446655440000";
    const OTHER_PAGE: &str = "550e8400-e29b-41d4-a716-446655440001";

    fn read(value: &Value) -> Result<CommunityStatusPagePolicies, String> {
        CommunityStatusPagePolicies::from_env(
            &EnvSource::from_pairs([(SETTING, value.to_string())]),
            true,
        )
    }

    #[test]
    fn combines_the_operators_policy_with_the_pages_settings() -> Result<(), String> {
        let policies = read(&json!({
            (PAGE.to_uppercase()): {
                "maxReaderSessionHours": 12.0,
                "privateSubscribersOnly": true,
                "subscriberEmailDomains": " @example.com;corp.example.com, EXAMPLE.COM\u{a0}"
            }
        }))?;
        assert_eq!(
            policies.effective_reader_session_hours(PAGE, Some(4)),
            Some(4)
        );
        assert_eq!(
            policies.effective_reader_session_hours(PAGE, Some(24)),
            Some(12)
        );
        assert_eq!(
            policies.effective_reader_session_hours(PAGE, Some(8761)),
            Some(12)
        );
        assert_eq!(
            policies.effective_reader_session_hours(OTHER_PAGE, Some(24)),
            Some(24)
        );
        assert!(policies.limits_subscribers_to_private_users(PAGE, false));
        assert!(policies.limits_subscribers_to_private_users(OTHER_PAGE, true));
        assert!(!policies.limits_subscribers_to_private_users(OTHER_PAGE, false));
        let policy = policies.get(PAGE).ok_or("missing policy")?;
        assert!(policy.allows_subscriber_email("Ada@north.example.com"));
        assert!(!policy.allows_subscriber_email("ada@incorrect-example.com"));
        assert!(!policy.allows_subscriber_email("ada@evil.test@example.com"));
        assert_eq!(
            policies.subscriber_settings(),
            json!({ (PAGE): {
            "privateSubscribersOnly": true,
            "subscriberEmailDomains": "example.com\ncorp.example.com"
        } })
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_and_ambiguous_operator_settings() {
        for entry in [
            json!(null),
            json!({"unknown": true}),
            json!({"maxReaderSessionHours": 0}),
            json!({"maxReaderSessionHours": 8761}),
            json!({"maxReaderSessionHours": 1.5}),
            json!({"maxReaderSessionHours": null}),
            json!({"privateSubscribersOnly": "true"}),
            json!({"subscriberEmailDomains": "example.com, not_a_domain"}),
            json!({"subscriberEmailDomains": "example.1"}),
            json!({"subscriberEmailDomains": null}),
        ] {
            assert!(read(&json!({ (PAGE): entry })).is_err(), "{entry}");
        }
        assert!(read(&json!({ "550e8400e29b41d4a716446655440000": {} })).is_err());
        assert!(read(&json!({ (PAGE): {}, (PAGE.to_uppercase()): {} })).is_err());
    }

    #[test]
    fn disabled_configuration_ignores_invalid_text_and_blank_is_valid() -> Result<(), String> {
        let malformed = EnvSource::from_pairs([(SETTING, "{")]);
        assert!(CommunityStatusPagePolicies::from_env(&malformed, true).is_err());
        let disabled = CommunityStatusPagePolicies::from_env(&malformed, false)?;
        assert!(disabled.get(PAGE).is_none());
        let blank = EnvSource::from_pairs([(SETTING, " \n")]);
        assert!(CommunityStatusPagePolicies::from_env(&blank, true)?
            .get(PAGE)
            .is_none());
        Ok(())
    }
}
