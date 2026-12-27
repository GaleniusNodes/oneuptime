//! Galenius branding settings for a self-hosted Community installation.

use ou_config::EnvSource;
use ou_frontend_host::spa::ProductBranding;
use ou_notifications::email_templates::EmailBranding;

use crate::edition::Edition;

const COMMUNITY_BRAND_SETTING: &str = "ONEUPTIME_COMMUNITY_BRAND";
const HIDE_STATUS_PAGE_CREDIT_SETTING: &str = "ONEUPTIME_COMMUNITY_HIDE_STATUS_PAGE_CREDIT";

pub(super) const GALENIUS_ACCENT: &str = "galenius";
pub(super) const GALENIUS_FAVICON_URL: &str =
    "/oneuptime-assets/brand/galenius/galenius-mark-v1.svg";

fn is_self_hosted_community(env: &EnvSource, enterprise_loaded: bool) -> bool {
    !enterprise_loaded && !crate::billing_enabled(env)
}

pub(crate) fn community_product_branding(
    env: &EnvSource,
    enterprise_loaded: bool,
) -> Option<ProductBranding> {
    (is_self_hosted_community(env, enterprise_loaded)
        && env.get(COMMUNITY_BRAND_SETTING) == Some(GALENIUS_ACCENT))
    .then(|| ProductBranding {
        product_name: Some("Galenius Uptime".to_string()),
        website_url: Some("https://galeniusnodes.com".to_string()),
        logo_url: Some("/oneuptime-assets/brand/galenius/galenius-logo-v1.svg".to_string()),
        dark_logo_url: Some(
            "/oneuptime-assets/brand/galenius/galenius-logo-dark-v1.svg".to_string(),
        ),
        favicon_url: Some(GALENIUS_FAVICON_URL.to_string()),
        ..ProductBranding::default()
    })
}

/// Keep the frontend's name and website, without attaching the browser SVGs to mail.
pub(crate) fn community_email_branding(
    env: &EnvSource,
    enterprise_loaded: bool,
) -> Option<EmailBranding> {
    community_product_branding(env, enterprise_loaded).map(|branding| EmailBranding {
        product_name: branding.product_name,
        website_url: branding.website_url,
        ..EmailBranding::default()
    })
}

pub(crate) fn community_hides_status_page_credit(env: &EnvSource, edition: &Edition) -> bool {
    is_self_hosted_community(env, edition.is_enterprise())
        && env.parse_switch(
            HIDE_STATUS_PAGE_CREDIT_SETTING,
            false,
            true,
            &mut Vec::new(),
        )
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::edition::{decide, EnterpriseModule};

    #[derive(Debug)]
    struct Enterprise;

    impl EnterpriseModule for Enterprise {
        fn name(&self) -> &str {
            "enterprise"
        }

        fn version(&self) -> &str {
            "0"
        }
    }

    #[test]
    fn galenius_brand_and_credit_are_separate_self_hosted_community_settings(
    ) -> Result<(), Box<dyn std::error::Error>> {
        for (pairs, brand, hide_credit) in [
            (None, false, false),
            (Some((COMMUNITY_BRAND_SETTING, "galenius")), true, false),
            (Some((COMMUNITY_BRAND_SETTING, "Galenius")), false, false),
            (Some((HIDE_STATUS_PAGE_CREDIT_SETTING, "true")), false, true),
            (
                Some((HIDE_STATUS_PAGE_CREDIT_SETTING, "True")),
                false,
                false,
            ),
        ] {
            let env = EnvSource::from_pairs(pairs);
            let community = decide(&env, None)?;
            assert_eq!(
                community_product_branding(&env, community.is_enterprise()).is_some(),
                brand
            );
            assert_eq!(
                community_hides_status_page_credit(&env, &community),
                hide_credit
            );
        }
        Ok(())
    }

    #[test]
    fn community_brand_and_credit_do_not_apply_when_enterprise_or_billing_is_active(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let pairs = [
            (COMMUNITY_BRAND_SETTING, "galenius"),
            (HIDE_STATUS_PAGE_CREDIT_SETTING, "true"),
            ("ALLOW_BILLING_WITHOUT_ENTERPRISE", "true"),
        ];
        let env = EnvSource::from_pairs(pairs);
        let enterprise = decide(&env, Some(Arc::new(Enterprise)))?;
        assert!(community_product_branding(&env, enterprise.is_enterprise()).is_none());
        assert!(!community_hides_status_page_credit(&env, &enterprise));

        let cloud_env =
            EnvSource::from_pairs(pairs.into_iter().chain([("BILLING_ENABLED", "true")]));
        let cloud = decide(&cloud_env, None)?;
        assert!(community_product_branding(&cloud_env, cloud.is_enterprise()).is_none());
        assert!(!community_hides_status_page_credit(&cloud_env, &cloud));
        Ok(())
    }
}
