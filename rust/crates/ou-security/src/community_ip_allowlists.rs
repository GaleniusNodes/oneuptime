//! Installation-level IP restrictions for public resources on Community deployments.

use std::collections::{BTreeMap, HashMap};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::Arc;

use ou_config::{js, EnvSource};
use serde::de::{Error as _, MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::Value;

use crate::client_ip::in_ipv4_range;

const ENV_KEY: &str = "ONEUPTIME_COMMUNITY_IP_ALLOWLISTS";
const OBJECT_PROBLEM: &str = "expects a JSON object keyed by resource type and ID.";
const ID_PROBLEM: &str = "requires unique resource UUIDs per type.";
const ENTRY_PROBLEM: &str =
    "requires a nonempty array of IP addresses or IPv4 CIDR ranges per resource.";

/// The resource types covered by the installation policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PublicResourceKind {
    /// A status page.
    StatusPage,
    /// A public dashboard.
    Dashboard,
    /// A public form.
    Form,
}

type ResourceAllowlists = BTreeMap<String, Vec<String>>;

/// Additional IP restrictions, keyed by resource type and case-insensitive UUID.
#[derive(Debug, Clone, Default)]
pub struct CommunityIpAllowlists(Arc<HashMap<PublicResourceKind, ResourceAllowlists>>);

impl CommunityIpAllowlists {
    /// Reads the Community setting. The app decides whether its edition uses it.
    pub fn from_env(env: &EnvSource) -> Result<Self, String> {
        let Some(raw) = env.get(ENV_KEY).filter(|raw| !js::trim(raw).is_empty()) else {
            return Ok(Self::default());
        };
        let raw: ConfigMap<ConfigMap<Value>> = serde_json::from_str(raw).map_err(|error| {
            let reason = if error.to_string().starts_with(ID_PROBLEM) {
                ID_PROBLEM
            } else {
                OBJECT_PROBLEM
            };
            format!("{ENV_KEY} {reason}")
        })?;
        let mut policies = HashMap::new();
        for (resource, entries) in raw.0 {
            let resource = match resource.as_str() {
                "statusPages" => PublicResourceKind::StatusPage,
                "dashboards" => PublicResourceKind::Dashboard,
                "forms" => PublicResourceKind::Form,
                _ => {
                    return Err(format!(
                        "{ENV_KEY} resource types are statusPages, dashboards and forms."
                    ));
                }
            };
            let mut allowlists = BTreeMap::new();
            for (id, entries) in entries.0 {
                if !is_uuid(&id) || allowlists.contains_key(&id.to_ascii_lowercase()) {
                    return Err(format!("{ENV_KEY} {ID_PROBLEM}"));
                }
                let validated = entries
                    .as_array()
                    .filter(|entries| !entries.is_empty())
                    .and_then(|entries| entries.iter().map(read_entry).collect::<Option<Vec<_>>>())
                    .ok_or_else(|| format!("{ENV_KEY} {ENTRY_PROBLEM}"))?;
                allowlists.insert(id.to_ascii_lowercase(), validated);
            }
            policies.insert(resource, allowlists);
        }
        Ok(Self(Arc::new(policies)))
    }

    /// Whether this resource type has at least one configured allowlist.
    pub fn has_allowlists_for(&self, resource: PublicResourceKind) -> bool {
        self.0.get(&resource).is_some_and(|lists| !lists.is_empty())
    }

    /// Whether this resource has an installation allowlist.
    pub fn has_allowlist(&self, resource: PublicResourceKind, resource_id: &str) -> bool {
        self.allowlist(resource, resource_id).is_some()
    }

    /// An unconfigured resource is unrestricted. A configured resource requires a valid,
    /// matching client IP. Check database-backed access rules separately.
    pub fn allows(
        &self,
        resource: PublicResourceKind,
        resource_id: &str,
        client_ip: Option<&str>,
    ) -> bool {
        self.allowlist(resource, resource_id).is_none_or(|entries| {
            let Some(ip) = client_ip.and_then(|ip| ip.parse::<IpAddr>().ok()) else {
                return false;
            };
            // Only mapped addresses stand for IPv4 in the installation policy.
            let address = ip.to_canonical().to_string();
            entries
                .iter()
                .any(|entry| entry == &address || in_ipv4_range(entry, &address))
        })
    }

    fn allowlist(&self, resource: PublicResourceKind, resource_id: &str) -> Option<&[String]> {
        let lists = self.0.get(&resource)?;
        if resource_id.bytes().any(|byte| byte.is_ascii_uppercase()) {
            lists.get(&resource_id.to_ascii_lowercase())
        } else {
            lists.get(resource_id)
        }
        .map(Vec::as_slice)
    }
}

/// Preserve uniqueness before deserialization can replace a JSON object's repeated key.
struct ConfigMap<V>(BTreeMap<String, V>);

impl<'de, V: Deserialize<'de>> Deserialize<'de> for ConfigMap<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct ConfigMapVisitor<V>(std::marker::PhantomData<V>);

        impl<'de, V: Deserialize<'de>> Visitor<'de> for ConfigMapVisitor<V> {
            type Value = ConfigMap<V>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON object with unique keys")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut values = BTreeMap::new();
                while let Some((key, value)) = map.next_entry()? {
                    if values.insert(key, value).is_some() {
                        return Err(A::Error::custom(ID_PROBLEM));
                    }
                }
                Ok(ConfigMap(values))
            }
        }

        deserializer.deserialize_map(ConfigMapVisitor(std::marker::PhantomData))
    }
}

fn is_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

fn read_entry(value: &Value) -> Option<String> {
    let entry = value
        .as_str()
        .filter(|entry| !entry.contains(['\r', '\n']))?;
    let entry = js::trim(entry);
    if let Ok(ip) = entry.parse::<IpAddr>() {
        return match ip {
            IpAddr::V6(ip) if ip.to_ipv4_mapped().is_some() => None,
            _ => Some(ip.to_string()),
        };
    }

    let (address, prefix) = entry.split_once('/')?;
    address.parse::<Ipv4Addr>().ok()?;
    if !(1..=2).contains(&prefix.len()) || !prefix.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let prefix = prefix.parse::<u8>().ok()?;
    (1..=32).contains(&prefix).then(|| entry.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";

    fn read(value: &str) -> Result<CommunityIpAllowlists, String> {
        CommunityIpAllowlists::from_env(&EnvSource::from_pairs([(ENV_KEY, value)]))
    }

    #[test]
    fn restricts_only_configured_resources_and_normalizes_addresses() -> Result<(), String> {
        let policies = read(
            &json!({
                "statusPages": { (ID.to_ascii_uppercase()): [" 203.0.113.0/24 ", "2001:DB8::9"] },
                "forms": { (ID): ["192.0.2.1"] }
            })
            .to_string(),
        )?;
        let status_page = PublicResourceKind::StatusPage;
        assert!(policies.has_allowlists_for(status_page));
        assert!(policies.has_allowlist(status_page, &ID.to_ascii_uppercase()));
        assert!(policies.allows(status_page, ID, Some("::ffff:203.0.113.1")));
        assert!(policies.allows(status_page, ID, Some("2001:db8:0:0:0:0:0:9")));
        assert!(!policies.allows(status_page, ID, Some("192.0.2.1")));
        assert!(!policies.allows(status_page, ID, Some("64:ff9b::203.0.113.1")));
        assert!(!policies.allows(status_page, ID, Some("2002:cb00:7101::1")));
        assert!(!policies.allows(status_page, ID, Some("invalid")));
        assert!(!policies.allows(status_page, ID, None));
        assert!(policies.allows(PublicResourceKind::Form, ID, Some("192.0.2.1")));
        assert!(policies.allows(PublicResourceKind::Dashboard, ID, None));
        assert!(!policies.has_allowlists_for(PublicResourceKind::Dashboard));
        assert!(read("  ")?.allows(status_page, ID, None));
        Ok(())
    }

    #[test]
    fn refuses_ambiguous_or_unusable_configuration() {
        for raw in [
            "{".to_owned(),
            "null".to_owned(),
            json!({"dashboard": { (ID): ["192.0.2.1"] }}).to_string(),
            json!({"dashboards": { "invalid-uuid": ["192.0.2.1"] }}).to_string(),
            json!({"dashboards": { (ID): ["192.0.2.1"], (ID.to_ascii_uppercase()): ["192.0.2.2"] }}).to_string(),
            format!(r#"{{"dashboards":{{"{ID}":["192.0.2.1"],"{ID}":["192.0.2.2"]}}}}"#),
            json!({"dashboards": { (ID): [] }}).to_string(),
            json!({"dashboards": { (ID): ["203.0.113.0/0"] }}).to_string(),
            json!({"dashboards": { (ID): ["2001:db8::/32"] }}).to_string(),
            json!({"dashboards": { (ID): ["::ffff:203.0.113.1"] }}).to_string(),
            json!({"dashboards": { (ID): ["203.0.113.1\n203.0.113.2"] }}).to_string(),
        ] {
            assert!(read(&raw).is_err_and(|error| error.starts_with(ENV_KEY)), "{raw}");
        }
    }
}
