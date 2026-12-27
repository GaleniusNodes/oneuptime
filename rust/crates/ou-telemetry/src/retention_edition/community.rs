use std::collections::HashMap;

use serde_json::{Map, Value};
use uuid::Uuid;

use super::RetentionOverrides;
use crate::service_resolution::TelemetryPillar;

pub(super) const SETTING: &str = "ONEUPTIME_COMMUNITY_TELEMETRY_RETENTION";
const MAX_DAYS: i64 = 3650;
const SIGNALS: [TelemetryPillar; 5] = [
    TelemetryPillar::Logs,
    TelemetryPillar::Traces,
    TelemetryPillar::Metrics,
    TelemetryPillar::Profiles,
    TelemetryPillar::SecurityEvents,
];

pub(super) struct Policy {
    installation: Value,
    projects: HashMap<Uuid, ProjectPolicy>,
}

struct ProjectPolicy {
    signals: Value,
    resources: HashMap<Uuid, ResourcePolicy>,
}

struct ResourcePolicy {
    days: Option<i64>,
    signals: Option<Value>,
}

impl Policy {
    pub(super) fn read(raw: Option<&str>, enabled: bool) -> Result<Option<Self>, String> {
        let Some(raw) = raw.filter(|raw| enabled && !raw.trim().is_empty()) else {
            return Ok(None);
        };
        let json = serde_json::from_str::<Value>(raw)
            .map_err(|_| format!("{SETTING} must contain a JSON object."))?;
        Self::parse(json).map(Some).ok_or_else(|| {
            format!("{SETTING} expects retention policies with whole days from 1 to {MAX_DAYS}.")
        })
    }

    fn parse(json: Value) -> Option<Self> {
        let mut installation = json.as_object()?.clone();
        let projects = installation
            .remove("projects")
            .unwrap_or(Value::Object(Map::new()));
        validate_signals(&installation)?;
        let projects = parse_ids(&projects, |value| {
            let project = value.as_object()?;
            if !only_keys(project, &["signals", "resources"]) {
                return None;
            }
            let mut merged = installation.clone();
            if let Some(signals) = project.get("signals") {
                let signals = signals.as_object()?;
                validate_signals(signals)?;
                merge_project_signals(&mut merged, signals);
            }
            let resources = match project.get("resources") {
                Some(resources) => parse_ids(resources, ResourcePolicy::parse)?,
                None => HashMap::new(),
            };
            Some(ProjectPolicy {
                signals: Value::Object(merged),
                resources,
            })
        })?;
        Some(Self {
            installation: Value::Object(installation),
            projects,
        })
    }

    pub(super) fn for_scope(
        &self,
        project_id: &str,
        verified_resource_id: Option<&str>,
    ) -> RetentionOverrides<'_> {
        let project = Uuid::parse_str(project_id)
            .ok()
            .and_then(|id| self.projects.get(&id));
        let resource = project
            .zip(verified_resource_id.and_then(|id| Uuid::parse_str(id).ok()))
            .and_then(|(project, id)| project.resources.get(&id));
        RetentionOverrides {
            resource_config: resource.and_then(|resource| resource.signals.as_ref()),
            resource_days: resource.and_then(|resource| resource.days),
            project_config: Some(project.map_or(&self.installation, |p| &p.signals)),
        }
    }
}

impl ResourcePolicy {
    fn parse(value: &Value) -> Option<Self> {
        let policy = value.as_object()?;
        if !only_keys(policy, &["days", "signals"]) {
            return None;
        }
        let days = match policy.get("days") {
            Some(days) => Some(whole_days(days)?),
            None => None,
        };
        let signals = policy.get("signals");
        if let Some(signals) = signals {
            validate_signals(signals.as_object()?)?;
        }
        Some(Self {
            days,
            signals: signals.cloned(),
        })
    }
}

fn parse_ids<T>(value: &Value, parse: impl Fn(&Value) -> Option<T>) -> Option<HashMap<Uuid, T>> {
    value
        .as_object()?
        .iter()
        .map(|(key, value)| {
            let id = Uuid::parse_str(key).ok()?;
            if id.to_string() != *key {
                return None;
            }
            Some((id, parse(value)?))
        })
        .collect()
}

fn whole_days(value: &Value) -> Option<i64> {
    let days = value.as_f64()?;
    (days.fract() == 0.0 && (1.0..=MAX_DAYS as f64).contains(&days)).then_some(days as i64)
}

fn only_keys(object: &Map<String, Value>, allowed: &[&str]) -> bool {
    object.keys().all(|key| allowed.contains(&key.as_str()))
}

fn validate_signals(signals: &Map<String, Value>) -> Option<()> {
    for (name, value) in signals {
        let pillar = SIGNALS
            .into_iter()
            .find(|pillar| pillar.config_key() == name)?;
        let signal = value.as_object()?;
        for (field, value) in signal {
            match (field.as_str(), bucket_field(pillar)) {
                ("default", _) => {
                    whole_days(value)?;
                }
                (field, Some(bucket_field)) if field == bucket_field => {
                    for (bucket, days) in value.as_object()? {
                        if !pillar.retention_buckets().contains(&bucket.as_str()) {
                            return None;
                        }
                        whole_days(days)?;
                    }
                }
                _ => return None,
            }
        }
    }
    Some(())
}

fn bucket_field(pillar: TelemetryPillar) -> Option<&'static str> {
    match pillar {
        TelemetryPillar::Logs => Some("bySeverity"),
        TelemetryPillar::Traces => Some("byStatus"),
        _ => None,
    }
}

fn merge_project_signals(base: &mut Map<String, Value>, project: &Map<String, Value>) {
    for pillar in SIGNALS {
        let key = pillar.config_key();
        let Some(project_signal) = project.get(key).and_then(Value::as_object) else {
            continue;
        };
        let inherited = bucket_field(pillar)
            .filter(|_| !project_signal.contains_key("default"))
            .zip(base.get(key).and_then(Value::as_object));
        let merged = if let Some((bucket_field, installation)) = inherited {
            let mut signal = installation.clone();
            if let Some(project_buckets) =
                project_signal.get(bucket_field).and_then(Value::as_object)
            {
                let mut buckets = signal
                    .get(bucket_field)
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                buckets.extend(project_buckets.clone());
                signal.insert(bucket_field.to_owned(), Value::Object(buckets));
            }
            signal
        } else {
            project_signal.clone()
        };
        base.insert(key.to_owned(), Value::Object(merged));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service_resolution::resolve_days;
    use serde_json::json;

    const PROJECT: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";
    const RESOURCE: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdef";
    const OTHER_PROJECT: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdf0";

    #[test]
    fn scoped_rules_merge_buckets_replace_explicit_defaults_and_respect_caps() -> Result<(), String>
    {
        let raw = json!({
            "logs": {"default": 7, "bySeverity": {"Error": 40, "Fatal": 60}},
            "traces": {"default": 9, "byStatus": {"2": 70}},
            "metrics": {"default": 8},
            "projects": {(PROJECT): {
                "signals": {"logs": {"bySeverity": {"Error": 50}}, "traces": {"default": 6}},
                "resources": {(RESOURCE): {"days": 12, "signals": {"logs": {"bySeverity": {"Fatal": 80}}}}}
            }}
        });
        let policy = Policy::read(Some(&raw.to_string()), true)?.ok_or("missing policy")?;
        let days = |pillar, bucket, project, resource, cap| {
            resolve_days(
                pillar,
                bucket,
                policy.for_scope(project, resource),
                Some(15),
                cap,
            )
        };
        assert_eq!(
            days(TelemetryPillar::Logs, Some("Error"), PROJECT, None, None),
            50
        );
        assert_eq!(
            days(TelemetryPillar::Logs, Some("Fatal"), PROJECT, None, None),
            60
        );
        assert_eq!(
            days(
                TelemetryPillar::Logs,
                Some("Fatal"),
                PROJECT,
                Some(RESOURCE),
                Some(65)
            ),
            65
        );
        assert_eq!(
            days(
                TelemetryPillar::Logs,
                Some("Error"),
                PROJECT,
                Some(RESOURCE),
                None
            ),
            12
        );
        assert_eq!(
            days(
                TelemetryPillar::Logs,
                Some("Error"),
                OTHER_PROJECT,
                Some(RESOURCE),
                None
            ),
            40
        );
        assert_eq!(
            days(TelemetryPillar::Traces, Some("2"), PROJECT, None, None),
            6
        );
        assert_eq!(days(TelemetryPillar::Metrics, None, PROJECT, None, None), 8);
        assert_eq!(
            days(TelemetryPillar::SecurityEvents, None, PROJECT, None, None),
            15
        );
        Ok(())
    }

    #[test]
    fn invalid_policies_are_refused_in_community_only() {
        for raw in [
            "{",
            "null",
            r#"{"logs":{"default":0}}"#,
            r#"{"logs":{"default":3651}}"#,
            r#"{"logs":{"default":7.5}}"#,
            r#"{"logs":{"default":null}}"#,
            r#"{"logs":{"bySeverity":{"Info":7}}}"#,
            r#"{"traces":{"byStatus":{"3":7}}}"#,
            r#"{"profiles":{"byStatus":{}}}"#,
            r#"{"projects":{"018F7ABD-D2D8-7F4E-9DC1-E08B90F1CDEE":{}}}"#,
        ] {
            assert!(Policy::read(Some(raw), true).is_err(), "{raw}");
            assert!(matches!(Policy::read(Some(raw), false), Ok(None)));
        }
        assert!(matches!(Policy::read(Some(" "), true), Ok(None)));
        assert!(matches!(
            Policy::read(Some(r#"{"logs":{"default":3650.0}}"#), true),
            Ok(Some(_))
        ));
    }
}
