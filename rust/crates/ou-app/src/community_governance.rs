//! Server-configured governance in Community Operations. The HTTP routes authenticate
//! master admins and restrict these operations to Community installs.

mod role_policy;
mod team_compliance;

pub(crate) use role_policy::apply_role_policy;
pub(crate) use team_compliance::team_compliance_page;

use ou_config::EnvSource;
use serde::de::DeserializeOwned;
use uuid::Uuid;

fn process_setting(name: &str) -> EnvSource {
    EnvSource::from_os_pairs(std::env::var_os(name).map(|value| (name.into(), value)))
}

fn setting(name: &str) -> Option<String> {
    process_setting(name)
        .get(name)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

fn read_policy<T: DeserializeOwned>(
    raw: Option<&str>,
    disabled: &str,
    invalid_json: &str,
    invalid_policy: &str,
) -> Result<T, String> {
    let raw = raw.ok_or(disabled)?;
    let value: serde_json::Value = serde_json::from_str(raw).map_err(|_| invalid_json)?;
    serde_json::from_value(value).map_err(|_| invalid_policy.to_owned())
}

// ObjectID accepts only the conventional hyphenated representation.
fn object_id(id: &str) -> Option<Uuid> {
    if id.len() != 36 {
        return None;
    }
    Uuid::parse_str(id).ok()
}
