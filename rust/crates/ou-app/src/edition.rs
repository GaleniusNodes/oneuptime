//! The server's edition, decided as it boots, as Node's
//! `packages/App/Utils/EnterpriseLoader.ts` decides it: `ONEUPTIME_EDITION`
//! asks for one (`auto`, `community` or `enterprise`), and the Enterprise
//! Edition runs only where its module is there to load. Here the module is
//! what the build hands [`crate::compose`]: an Enterprise build of the
//! server passes its own, and the Community build (`rust/bins/oneuptime`,
//! which nothing in `ee/` is linked into) passes none.
//!
//! The boot stops where Node's stops, with Node's words: an unrecognised
//! `ONEUPTIME_EDITION`, `ONEUPTIME_EDITION=enterprise` without the module,
//! billing without it (unless `ALLOW_BILLING_WITHOUT_ENTERPRISE=true`, a
//! development escape hatch), and `IS_ENTERPRISE_EDITION=true` without it.

use std::sync::Arc;

use ou_auth::session_length::{community_session_lengths, SessionLengthSource};
use ou_config::community_status_page::CommunityStatusPagePolicies;
use ou_config::EnvSource;
use ou_security::CommunityIpAllowlists;

use crate::enterprise::{self, EnterpriseContext};

/// What `ONEUPTIME_EDITION` asks for (Node's `OneUptimeEditionSetting`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditionSetting {
    /// The Enterprise Edition where its module is there, else the Community Edition.
    Auto,
    /// The Community Edition, even where the Enterprise module is there.
    Community,
    /// The Enterprise Edition: without its module, the server does not start.
    Enterprise,
}

impl EditionSetting {
    /// The settings `ONEUPTIME_EDITION` takes (`ONEUPTIME_EDITION_SETTINGS`).
    pub const ALL: [Self; 3] = [Self::Auto, Self::Community, Self::Enterprise];

    /// Its name, as `ONEUPTIME_EDITION` writes it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Community => "community",
            Self::Enterprise => "enterprise",
        }
    }

    /// `ONEUPTIME_EDITION` as Node's `parseOneUptimeEdition` reads it: unset
    /// or blank is `auto`; otherwise a setting's name, trimmed, in any case;
    /// anything else is none.
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        let value = raw.unwrap_or_default().trim().to_lowercase();
        if value.is_empty() {
            return Some(Self::Auto);
        }
        Self::ALL
            .into_iter()
            .find(|setting| setting.as_str() == value)
    }
}

// The Enterprise Edition's module, as an Enterprise build of the server
// hands it to `crate::compose` (Node's `EnterpriseServerModule`): what the
// server takes from it is `crate::enterprise`'s. The Community build has none.
pub use crate::enterprise::EnterpriseModule;

/// The edition the server runs.
#[derive(Debug, Clone)]
pub struct Edition {
    setting: EditionSetting,
    module: Option<Arc<dyn EnterpriseModule>>,
    community_ip_allowlists: CommunityIpAllowlists,
    status_page_policies: CommunityStatusPagePolicies,
    community_session_lengths: Option<Arc<dyn SessionLengthSource>>,
}

impl Edition {
    /// What `ONEUPTIME_EDITION` asked for.
    pub fn setting(&self) -> EditionSetting {
        self.setting
    }

    /// Whether the Enterprise Edition runs: its module is loaded
    /// (Node's `EnterpriseEdition.isLoaded`).
    pub fn is_enterprise(&self) -> bool {
        self.module.is_some()
    }

    /// Installation-level IP restrictions for public resources.
    pub fn community_ip_allowlists(&self) -> &CommunityIpAllowlists {
        &self.community_ip_allowlists
    }

    /// The active installation session policy for sign-in, API, admin and realtime.
    pub fn session_lengths(
        &self,
        context: &EnterpriseContext<'_>,
    ) -> Option<Arc<dyn SessionLengthSource>> {
        match self.module() {
            Some(module) => enterprise::session_lengths(Some(module), context),
            None => self.community_session_lengths.clone(),
        }
    }

    /// Community operator restrictions for status pages on this installation.
    pub fn community_status_page_policies(&self) -> &CommunityStatusPagePolicies {
        &self.status_page_policies
    }

    /// The Enterprise module, where it is loaded.
    pub fn module(&self) -> Option<&Arc<dyn EnterpriseModule>> {
        self.module.as_ref()
    }
}

/// Why the server refuses to start as the edition it would run.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct EditionRefusal(pub String);

/// Whether the Enterprise Edition is asked for
/// (Node's `isEnterpriseEditionRequested`): `IS_ENTERPRISE_EDITION` is
/// exactly `true`, unless `ONEUPTIME_EDITION=community` chooses the
/// Community Edition.
pub fn is_enterprise_edition_requested(env: &EnvSource) -> bool {
    ou_frontend_host::spa::is_enterprise_edition_requested(env)
}

/// What Node says when `ONEUPTIME_EDITION=community` keeps the module out.
const COMMUNITY_CHOSEN: &str = "ONEUPTIME_EDITION=community: running the OneUptime Community Edition; the enterprise module is not loaded.";

/// What Node says when no module is there to load.
const NO_MODULE: &str =
    "No OneUptime Enterprise module found: running the OneUptime Community Edition.";

/// What Node says of billing without the module.
const BILLING_WITHOUT_ENTERPRISE: &str = "BILLING_ENABLED=true but the OneUptime Enterprise module is not loaded. The hosted deployment must run the Enterprise image: on the Community image SCIM and audit logging stop and the license server is not served.";

/// What Node says when `IS_ENTERPRISE_EDITION=true` finds no module.
const REQUESTED_BUT_NOT_LOADED: &str = "IS_ENTERPRISE_EDITION=true, but the OneUptime Enterprise module is not loaded, so this process would run as the Community Edition (the Community image contains no enterprise code). Refusing to start: the Community Edition does not serve SCIM (identity provider deprovisioning would stop), does not record audit logs and has no team compliance or Health dashboards, so starting would silently switch those off. To keep the Enterprise Edition, run the Enterprise image: with Docker Compose set APP_TAG=enterprise-<version> (for example APP_TAG=enterprise-release) in config.env and run \"npm run update\"; with Helm set image.type: enterprise-edition. To run the Community Edition, which does not include SCIM, audit logging, team compliance or the Health dashboards, set IS_ENTERPRISE_EDITION=false (or ONEUPTIME_EDITION=community).";

/// The edition the server runs, decided from `env` and the Enterprise
/// `module` the build has, as Node's `EnterpriseLoader.load` decides it;
/// a refusal where Node's boot stops.
pub fn decide(
    env: &EnvSource,
    module: Option<Arc<dyn EnterpriseModule>>,
) -> Result<Edition, EditionRefusal> {
    let raw = env.get("ONEUPTIME_EDITION");
    let Some(setting) = EditionSetting::parse(raw) else {
        let names: Vec<&str> = EditionSetting::ALL.iter().map(|s| s.as_str()).collect();
        return Err(EditionRefusal(format!(
            "ONEUPTIME_EDITION must be one of {} (or unset for auto), but it is \"{}\".",
            names.join(", "),
            raw.unwrap_or_default()
        )));
    };
    let module = match (setting, module) {
        (EditionSetting::Community, _) => {
            tracing::info!("{}", COMMUNITY_CHOSEN);
            None
        }
        (EditionSetting::Enterprise, None) => {
            return Err(EditionRefusal("ONEUPTIME_EDITION=enterprise, but the OneUptime Enterprise module was not found (this build of the server has none). This Enterprise image is broken; refusing to start as the Community Edition.".to_string()));
        }
        (EditionSetting::Auto, None) => {
            tracing::info!("{}", NO_MODULE);
            None
        }
        (_, Some(module)) => Some(module),
    };
    let mut edition = Edition {
        setting,
        module,
        community_ip_allowlists: CommunityIpAllowlists::default(),
        status_page_policies: CommunityStatusPagePolicies::default(),
        community_session_lengths: None,
    };
    enforce_boot_guards(env, &edition)?;
    if !edition.is_enterprise()
        && !crate::billing_enabled(env)
        && !is_enterprise_edition_requested(env)
    {
        edition.community_ip_allowlists =
            CommunityIpAllowlists::from_env(env).map_err(EditionRefusal)?;
        edition.status_page_policies =
            CommunityStatusPagePolicies::from_env(env, true).map_err(EditionRefusal)?;
        edition.community_session_lengths = community_session_lengths(env)
            .map_err(EditionRefusal)?
            .map(|lengths| Arc::new(lengths) as Arc<dyn SessionLengthSource>);
    }
    Ok(edition)
}

/// Node's `enforceBootGuards`: billing needs the Enterprise module unless
/// the escape hatch is open, and `IS_ENTERPRISE_EDITION=true` needs it.
fn enforce_boot_guards(env: &EnvSource, edition: &Edition) -> Result<(), EditionRefusal> {
    let mut warnings = Vec::new();
    // Exactly `true`, as `crate::billing_enabled` reads it.
    let billing = env.parse_switch("BILLING_ENABLED", false, true, &mut warnings);
    let allow_billing = env.parse_switch(
        "ALLOW_BILLING_WITHOUT_ENTERPRISE",
        false,
        true,
        &mut warnings,
    );
    for warning in &warnings {
        tracing::warn!(key = %warning.key, "{}", warning.message);
    }
    if billing && !edition.is_enterprise() {
        if !allow_billing {
            return Err(EditionRefusal(format!(
                "{BILLING_WITHOUT_ENTERPRISE} Set ALLOW_BILLING_WITHOUT_ENTERPRISE=true only for local development."
            )));
        }
        tracing::error!(
            "{BILLING_WITHOUT_ENTERPRISE} Continuing because ALLOW_BILLING_WITHOUT_ENTERPRISE=true."
        );
    }
    // Asked for by IS_ENTERPRISE_EDITION=true, which an explicit
    // ONEUPTIME_EDITION=community overrules: the server then runs as the
    // Community Edition its operator chose (Node only warns there, and its
    // guard is never reached with both read from the environment).
    if is_enterprise_edition_requested(env) && !edition.is_enterprise() {
        return Err(EditionRefusal(REQUESTED_BUT_NOT_LOADED.to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ou_security::PublicResourceKind;

    #[derive(Debug)]
    struct Enterprise;

    impl EnterpriseModule for Enterprise {
        fn name(&self) -> &str {
            "test"
        }

        fn version(&self) -> &str {
            "0"
        }
    }

    #[tokio::test]
    async fn community_policies_load_only_for_self_hosted_community(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let id = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";
        let env = EnvSource::from_pairs([
            ("ONEUPTIME_EDITION", "community"),
            ("IS_ENTERPRISE_EDITION", "true"),
            (
                "ONEUPTIME_COMMUNITY_SESSION_POLICY",
                r#"{"sessionLengthInMinutes":60}"#,
            ),
            (
                "ONEUPTIME_COMMUNITY_IP_ALLOWLISTS",
                r#"{"forms":{"018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee":["203.0.113.1"]}}"#,
            ),
        ]);
        let edition = decide(&env, Some(Arc::new(Enterprise)))?;
        let source = edition
            .community_session_lengths
            .ok_or("no Community session policy")?;
        assert_eq!(
            source
                .user_session_lengths()
                .await?
                .and_then(|lengths| lengths.standard.length_in_minutes),
            Some(60)
        );
        assert!(!edition
            .community_ip_allowlists
            .allows(PublicResourceKind::Form, id, None));

        let env = EnvSource::from_pairs([
            ("ONEUPTIME_COMMUNITY_SESSION_POLICY", "{"),
            ("ONEUPTIME_COMMUNITY_IP_ALLOWLISTS", "{"),
        ]);
        assert!(decide(&env, None).is_err());
        let enterprise = decide(&env, Some(Arc::new(Enterprise)))?;
        assert!(enterprise.community_session_lengths.is_none());
        assert!(enterprise
            .community_ip_allowlists
            .allows(PublicResourceKind::Form, id, None));

        let env = EnvSource::from_pairs([
            ("BILLING_ENABLED", "true"),
            ("ALLOW_BILLING_WITHOUT_ENTERPRISE", "true"),
            ("ONEUPTIME_COMMUNITY_SESSION_POLICY", "{"),
            ("ONEUPTIME_COMMUNITY_IP_ALLOWLISTS", "{"),
        ]);
        let cloud = decide(&env, None)?;
        assert!(cloud.community_session_lengths.is_none());
        assert!(cloud
            .community_ip_allowlists
            .allows(PublicResourceKind::Form, id, None));
        Ok(())
    }
}
