use std::collections::{BTreeMap, HashSet};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ou_crypto::{constant_time_eq_bytes, hmac_sha256_base64url, hmac_sha256_bytes};
use serde::{Deserialize, Deserializer};
use serde_json::json;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::protocol::parse_uuid;

pub(super) const ENV_KEY: &str = "ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS";
const TOKEN_PREFIX: &str = "galenius-scim";
pub(super) const TOKEN_LIFETIME_SECONDS: i64 = 3600;

pub(super) type Connections = BTreeMap<String, Connection>;

pub(super) struct Connection {
    pub(super) target: Target,
    token: DigestHex,
    oauth: Option<OAuthClient>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum TargetId {
    Project(Uuid),
    StatusPage(Uuid),
}

pub(super) enum Target {
    Project {
        project_id: Uuid,
        members_team_id: Uuid,
        groups: BTreeMap<String, Uuid>,
    },
    StatusPage(Uuid),
}

impl Target {
    fn id(&self) -> TargetId {
        match self {
            Self::Project { project_id, .. } => TargetId::Project(*project_id),
            Self::StatusPage(id) => TargetId::StatusPage(*id),
        }
    }

    pub(super) fn scope(&self, key: &str) -> String {
        let id = match self.id() {
            TargetId::Project(id) | TargetId::StatusPage(id) => id,
        };
        format!("{key}:{id}")
    }
}

struct DigestHex(String, [u8; 32]);

impl DigestHex {
    fn parse(value: String) -> Result<Self, ConfigError> {
        if value.len() != 64 || !value.bytes().all(is_lower_hex) {
            return Err(ConfigError::InvalidConnection);
        }
        let mut bytes = [0; 32];
        hex::decode_to_slice(&value, &mut bytes).map_err(|_| ConfigError::InvalidConnection)?;
        Ok(Self(value, bytes))
    }

    fn accepts(&self, value: &str) -> bool {
        constant_time_eq_bytes(&Sha256::digest(value.as_bytes()), &self.1)
    }
}

struct OAuthClient {
    id: String,
    secret: DigestHex,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RawConnection {
    Project {
        project_id: String,
        members_team_id: String,
        #[serde(default, deserialize_with = "present")]
        groups: Option<BTreeMap<String, String>>,
        token_sha256: String,
        #[serde(default, deserialize_with = "present")]
        oauth_client: Option<RawOAuthClient>,
    },
    StatusPage {
        status_page_id: String,
        token_sha256: String,
        #[serde(default, deserialize_with = "present")]
        oauth_client: Option<RawOAuthClient>,
    },
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}

pub(super) fn uses_oauth(connections: &Connections) -> bool {
    connections
        .values()
        .any(|connection| connection.oauth.is_some())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawOAuthClient {
    id: String,
    secret_sha256: String,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum ConfigError {
    #[error("ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS must contain a JSON object.")]
    InvalidJson,
    #[error("ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS contains an invalid connection.")]
    InvalidConnection,
    #[error("ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS requires distinct targets and credentials.")]
    ReusedTargetOrCredential,
    #[error(
        "ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS requires a distinct project team for each group."
    )]
    ReusedTeam,
    #[error("Community SCIM OAuth requires a non-default ENCRYPTION_SECRET.")]
    InsecureSigningSecret,
}

fn is_lower_hex(byte: u8) -> bool {
    byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
}

fn config_id(id: &str) -> Result<Uuid, ConfigError> {
    parse_uuid(id)
        .filter(|_| !id.bytes().any(|byte| byte.is_ascii_uppercase()))
        .ok_or(ConfigError::InvalidConnection)
}

fn project_target(
    project_id: &str,
    members_team_id: &str,
    groups: BTreeMap<String, String>,
) -> Result<Target, ConfigError> {
    let members_team_id = config_id(members_team_id)?;
    let mut ids = HashSet::from([members_team_id]);
    let mut mapped = BTreeMap::new();
    for (name, id) in groups {
        let name = ou_config::js::trim(&name);
        if name.is_empty() || name.encode_utf16().count() > 255 {
            return Err(ConfigError::InvalidConnection);
        }
        let id = config_id(&id)?;
        if !ids.insert(id) {
            return Err(ConfigError::ReusedTeam);
        }
        if mapped.insert(name.to_owned(), id).is_some() {
            return Err(ConfigError::InvalidConnection);
        }
    }
    Ok(Target::Project {
        project_id: config_id(project_id)?,
        members_team_id,
        groups: mapped,
    })
}

pub(super) fn parse_config(raw: Option<&str>) -> Result<Connections, ConfigError> {
    let Some(raw) = raw.filter(|raw| !ou_config::js::trim(raw).is_empty()) else {
        return Ok(BTreeMap::new());
    };
    let parsed =
        serde_json::from_str::<serde_json::Value>(raw).map_err(|_| ConfigError::InvalidJson)?;
    if !parsed.is_object() {
        return Err(ConfigError::InvalidConnection);
    }
    let raw = serde_json::from_value::<BTreeMap<String, RawConnection>>(parsed)
        .map_err(|_| ConfigError::InvalidConnection)?;

    let mut credentials = HashSet::new();
    let mut targets = HashSet::new();
    let mut connections = BTreeMap::new();
    for (key, entry) in raw {
        let start = key.as_bytes().first();
        if key.len() > 63
            || !start.is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
            || !key
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        {
            return Err(ConfigError::InvalidConnection);
        }
        let (target, token, oauth) = match entry {
            RawConnection::Project {
                project_id,
                members_team_id,
                groups,
                token_sha256,
                oauth_client,
            } => (
                project_target(&project_id, &members_team_id, groups.unwrap_or_default())?,
                token_sha256,
                oauth_client,
            ),
            RawConnection::StatusPage {
                status_page_id,
                token_sha256,
                oauth_client,
            } => (
                Target::StatusPage(config_id(&status_page_id)?),
                token_sha256,
                oauth_client,
            ),
        };
        let token = DigestHex::parse(token)?;
        if !targets.insert(target.id()) || !credentials.insert(token.1) {
            return Err(ConfigError::ReusedTargetOrCredential);
        }
        let oauth = oauth
            .map(|client| {
                if !(1..=63).contains(&client.id.len())
                    || !client
                        .id
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
                {
                    return Err(ConfigError::InvalidConnection);
                }
                let secret = DigestHex::parse(client.secret_sha256)?;
                if !credentials.insert(secret.1) {
                    return Err(ConfigError::ReusedTargetOrCredential);
                }
                Ok(OAuthClient {
                    id: client.id,
                    secret,
                })
            })
            .transpose()?;
        connections.insert(
            key,
            Connection {
                target,
                token,
                oauth,
            },
        );
    }
    Ok(connections)
}

impl Connection {
    pub(super) fn accepts_client_secret(&self, id: &str, secret: &str) -> bool {
        self.oauth.as_ref().is_some_and(|client| {
            id == client.id
                && (32..=1024).contains(&secret.encode_utf16().count())
                && client.secret.accepts(secret)
        })
    }

    fn signed_message(&self, key: &str, expiry: &str) -> Option<String> {
        let client = self.oauth.as_ref()?;
        Some(json!([TOKEN_PREFIX, key, self.token.0, client.secret.0, expiry]).to_string())
    }

    pub(super) fn issue_token(&self, key: &str, secret: &str, now_ms: i64) -> Option<String> {
        let expiry = (now_ms + TOKEN_LIFETIME_SECONDS * 1000).to_string();
        let message = self.signed_message(key, &expiry)?;
        let signature = hmac_sha256_base64url(secret.as_bytes(), message.as_bytes());
        Some(format!("{TOKEN_PREFIX}.{expiry}.{signature}"))
    }

    fn accepts_issued(&self, bearer: &str, key: &str, secret: &str, now_ms: i64) -> bool {
        let mut parts = bearer.split('.');
        let (Some(TOKEN_PREFIX), Some(expiry), Some(signature), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            return false;
        };
        if expiry.len() != 13
            || !expiry.bytes().all(|byte| byte.is_ascii_digit())
            || expiry
                .parse::<i64>()
                .map_or(true, |expiry| expiry <= now_ms)
            || signature.len() != 43
        {
            return false;
        }
        let (Ok(actual), Some(message)) = (
            URL_SAFE_NO_PAD.decode(signature),
            self.signed_message(key, expiry),
        ) else {
            return false;
        };
        constant_time_eq_bytes(
            &actual,
            &hmac_sha256_bytes(secret.as_bytes(), message.as_bytes()),
        )
    }

    pub(super) fn accepts_bearer(
        &self,
        authorization: Option<&str>,
        key: &str,
        secret: &str,
        now_ms: i64,
    ) -> bool {
        let Some((scheme, bearer)) = authorization
            .filter(|value| value.len() <= 1024)
            .and_then(|value| value.split_once(' '))
        else {
            return false;
        };
        scheme.eq_ignore_ascii_case("Bearer")
            && bearer.len() >= 32
            && bearer.bytes().all(|byte| (b'!'..=b'~').contains(&byte))
            && (self.accepts_issued(bearer, key, secret, now_ms) || self.token.accepts(bearer))
    }
}
