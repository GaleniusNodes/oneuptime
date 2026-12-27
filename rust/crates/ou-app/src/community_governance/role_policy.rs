use std::collections::{BTreeMap, BTreeSet};

use ou_config::js;
use ou_db_pg::grant_ceiling::{custom_role_permission_problem, is_permission};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

use super::{object_id, read_policy, setting};

const ENV: &str = "ONEUPTIME_COMMUNITY_ROLE_POLICY";
const INVALID_POLICY: &str = "The Community role policy is invalid.";
const MANUAL_CONFLICT: &str = "A manual permission conflicts with the role policy.";
const TARGET_UNAVAILABLE: &str = "A role assignment target is unavailable or outside this project.";
const LABEL_UNAVAILABLE: &str = "A role label is unavailable or outside this project.";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Role {
    name: String,
    #[serde(default)]
    team_ids: Vec<String>,
    #[serde(default)]
    api_key_ids: Vec<String>,
    permissions: Vec<PermissionSpec>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PermissionSpec {
    permission: String,
    #[serde(default)]
    scope: Scope,
    #[serde(default)]
    label_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
enum Scope {
    #[default]
    All,
    Owned,
    Labels,
}

impl Scope {
    const fn name(self) -> &'static str {
        match self {
            Self::All => "All",
            Self::Owned => "Owned",
            Self::Labels => "Labels",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Team,
    ApiKey,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Grant {
    kind: Kind,
    target_id: Uuid,
    permission: String,
    scope: Scope,
    label_ids: BTreeSet<Uuid>,
}

type ProjectPolicy = BTreeMap<String, Vec<Role>>;
type Grants = BTreeMap<String, Grant>;

fn canonical_uuid(id: &str) -> Option<Uuid> {
    object_id(id).filter(|uuid| uuid.to_string() == id)
}

fn valid_project_policy(roles: &[Role]) -> bool {
    roles.len() <= 75
        && roles.iter().all(|role| {
            let name_length = js::utf16_len(js::trim(&role.name));
            (1..=100).contains(&name_length)
                && role.team_ids.len() <= 100
                && role.api_key_ids.len() <= 100
                && role
                    .team_ids
                    .iter()
                    .chain(&role.api_key_ids)
                    .all(|id| canonical_uuid(id).is_some())
                && (1..=150).contains(&role.permissions.len())
                && role.permissions.iter().all(|spec| {
                    is_permission(&spec.permission)
                        && spec.label_ids.len() <= 40
                        && spec.label_ids.iter().all(|id| canonical_uuid(id).is_some())
                })
        })
}

// PermissionHelper.getRolePermissionProps(), also used by the Rust custom-role hook.
const BUILT_IN_ROLES: &[&str] = &[
    "ProjectOwner",
    "ProjectMember",
    "ProjectAdmin",
    "IncidentAdmin",
    "IncidentMember",
    "IncidentViewer",
    "AlertAdmin",
    "AlertMember",
    "AlertViewer",
    "MonitorAdmin",
    "MonitorMember",
    "MonitorViewer",
    "StatusPageAdmin",
    "StatusPageMember",
    "StatusPageViewer",
    "OnCallAdmin",
    "OnCallMember",
    "OnCallViewer",
    "ScheduledMaintenanceAdmin",
    "ScheduledMaintenanceMember",
    "ScheduledMaintenanceViewer",
    "TelemetryAdmin",
    "TelemetryMember",
    "TelemetryViewer",
    "SecurityAdmin",
    "SecurityMember",
    "SecurityViewer",
    "SettingsAdmin",
    "SettingsMember",
    "SettingsViewer",
    "BillingAdmin",
    "BillingMember",
    "BillingViewer",
    "Viewer",
    "WorkflowAdmin",
    "WorkflowMember",
    "WorkflowViewer",
    "RunbookAdmin",
    "RunbookMember",
    "RunbookViewer",
];

fn role_name_key(name: &str) -> String {
    name.split(js::is_whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn grants_for_project(raw: Option<&str>, project_id: Uuid) -> Result<Grants, String> {
    let policy: ProjectPolicy = read_policy(
        raw,
        "Community role policies are disabled.",
        "The Community role policy is not valid JSON.",
        INVALID_POLICY,
    )?;
    if !policy
        .iter()
        .all(|(id, roles)| canonical_uuid(id).is_some() && valid_project_policy(roles))
    {
        return Err(INVALID_POLICY.to_owned());
    }
    let roles = policy
        .get(&project_id.to_string())
        .ok_or("There is no role policy for this project.")?;
    plan_grants(roles)
}

fn plan_grants(roles: &[Role]) -> Result<Grants, String> {
    let mut grants: BTreeMap<_, Grant> = BTreeMap::new();
    let mut names = BTreeSet::new();
    for role in roles {
        let name = role_name_key(&role.name);
        if BUILT_IN_ROLES
            .iter()
            .filter_map(|permission| ou_schema_ir::permission_title(permission))
            .any(|title| role_name_key(title) == name)
            || !names.insert(name)
        {
            return Err("Choose a unique custom role name.".to_owned());
        }
        let targets = role
            .team_ids
            .iter()
            .map(|id| (Kind::Team, id))
            .chain(role.api_key_ids.iter().map(|id| (Kind::ApiKey, id)))
            .map(|(kind, id)| {
                canonical_uuid(id)
                    .map(|id| (kind, id))
                    .ok_or(INVALID_POLICY)
            })
            .collect::<Result<Vec<_>, _>>()?;
        for spec in &role.permissions {
            if let Some(problem) = custom_role_permission_problem(
                &json!(spec.permission),
                &json!(spec.scope),
                spec.label_ids.len(),
            ) {
                return Err(problem);
            }
            let label_ids = spec
                .label_ids
                .iter()
                .map(|id| canonical_uuid(id).ok_or(INVALID_POLICY))
                .collect::<Result<BTreeSet<_>, _>>()?;
            for &(kind, target_id) in &targets {
                if kind == Kind::ApiKey && spec.scope == Scope::Owned {
                    return Err("Owned permissions require a team assignment.".to_owned());
                }
                let identity = (kind, target_id, spec.permission.as_str());
                if let Some(previous) = grants.get_mut(&identity) {
                    if previous.scope == Scope::All {
                        continue;
                    }
                    if spec.scope != Scope::All {
                        if previous.scope != spec.scope {
                            return Err(
                                "A permission cannot combine Owned and Labels for the same target."
                                    .to_owned(),
                            );
                        }
                        previous.label_ids.extend(&label_ids);
                        continue;
                    }
                }
                grants.insert(
                    identity,
                    Grant {
                        kind,
                        target_id,
                        permission: spec.permission.clone(),
                        scope: spec.scope,
                        label_ids: label_ids.clone(),
                    },
                );
                if grants.len() > 2000 {
                    return Err("A project role policy can manage up to 2,000 grants.".to_owned());
                }
            }
        }
    }
    Ok(grants
        .into_values()
        .map(|grant| (grant_key(&grant), grant))
        .collect())
}

fn grant_key(grant: &Grant) -> String {
    // Match the Node ledger, including the target spelling and sorted labels.
    let material = json!([
        grant.kind,
        grant.target_id,
        grant.permission,
        grant.scope,
        grant.label_ids
    ]);
    ou_crypto::sha256_hex(material.to_string().as_bytes())
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct LedgerEntry {
    key: String,
    kind: Kind,
    target_id: Uuid,
    row_id: Uuid,
}

#[derive(Debug)]
struct PermissionRow {
    row_id: Uuid,
    kind: Kind,
    target_id: Uuid,
    permission: String,
    scope: Option<String>,
    is_block: bool,
    label_ids: BTreeSet<Uuid>,
}

impl PermissionRow {
    fn matches(&self, grant: &Grant) -> bool {
        let scope = self
            .scope
            .as_deref()
            .unwrap_or(if self.label_ids.is_empty() {
                "All"
            } else {
                "Labels"
            });
        scope == grant.scope.name() && self.label_ids == grant.label_ids
    }
}

#[derive(Debug, Default)]
struct Reconciliation<'a> {
    remove: Vec<&'a LedgerEntry>,
    create: Vec<(&'a str, &'a Grant)>,
    unchanged: usize,
}

fn reconcile<'a>(
    desired: &'a Grants,
    ledger: &'a [LedgerEntry],
    rows: &[PermissionRow],
) -> Result<Reconciliation<'a>, String> {
    let owners: BTreeMap<_, _> = ledger.iter().map(|entry| (entry.row_id, entry)).collect();
    let mut by_permission: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for row in rows {
        by_permission
            .entry((row.kind, row.target_id, row.permission.as_str()))
            .or_default()
            .push(row);
    }
    let mut retained = BTreeSet::new();
    let mut actions = Reconciliation::default();
    for (key, grant) in desired {
        let existing = by_permission.get(&(grant.kind, grant.target_id, &grant.permission[..]));
        let mut managed = None;
        let mut manual = false;
        let mut labeled_block = false;
        for row in existing.into_iter().flatten() {
            if row.is_block {
                labeled_block |= !row.label_ids.is_empty();
            } else if let Some(owner) = owners
                .get(&row.row_id)
                .filter(|owner| owner.kind == row.kind && owner.target_id == row.target_id)
            {
                if owner.key == *key && row.matches(grant) {
                    managed = Some(row.row_id);
                }
            } else if row.matches(grant) {
                manual = true;
            } else {
                return Err(MANUAL_CONFLICT.to_owned());
            }
        }

        if manual {
            actions.unchanged += 1;
        } else if let Some(row_id) = managed {
            retained.insert(row_id);
            actions.unchanged += 1;
        } else {
            if labeled_block && !grant.label_ids.is_empty() {
                return Err("Restriction labels are already assigned to this permission in the block permission list.".to_owned());
            }
            actions.create.push((key, grant));
        }
    }
    actions.remove = ledger
        .iter()
        .filter(|entry| !retained.contains(&entry.row_id))
        .collect();
    Ok(actions)
}

pub(crate) async fn apply_role_policy(
    pool: &PgPool,
    project_id: &str,
    _body: &Value,
    actor_id: &str,
) -> Result<Value, String> {
    // The operator's environment is the only source of policy; the HTTP body never supplies grants.
    let project_id = object_id(project_id).ok_or("Provide a project UUID.")?;
    let actor_id = object_id(actor_id).ok_or("The master admin session is unavailable.")?;
    let raw = setting(ENV);
    let desired = grants_for_project(raw.as_deref(), project_id)?;
    apply_grants(pool, project_id, actor_id, &desired).await
}

async fn apply_grants(
    pool: &PgPool,
    project_id: Uuid,
    actor_id: Uuid,
    desired: &Grants,
) -> Result<Value, String> {
    let mut tx = pool.begin().await.map_err(database_error)?;
    sqlx::query("SET LOCAL lock_timeout = '5s'")
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("community-role-policy:{project_id}"))
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;

    let project: Option<Uuid> = sqlx::query_scalar(
        r#"SELECT "_id" FROM "Project" WHERE "_id" = $1 AND "deletedAt" IS NULL FOR SHARE"#,
    )
    .bind(project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(database_error)?;
    if project.is_none() {
        return Err("Project not found.".to_owned());
    }

    let ledger = read_ledger(&mut tx, project_id).await?;
    let mut rows = Vec::new();
    let mut editable_teams = BTreeSet::new();
    for kind in [Kind::Team, Kind::ApiKey] {
        let wanted = desired
            .values()
            .filter(|grant| grant.kind == kind)
            .map(|grant| grant.target_id)
            .collect::<BTreeSet<_>>();
        let target_ids = wanted
            .iter()
            .copied()
            .chain(
                ledger
                    .iter()
                    .filter(|entry| entry.kind == kind)
                    .map(|entry| entry.target_id),
            )
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let available = available_targets(&mut tx, kind, project_id, &target_ids).await?;
        if !wanted.is_subset(&available) {
            return Err(TARGET_UNAVAILABLE.to_owned());
        }
        let permissions = desired
            .values()
            .filter(|grant| grant.kind == kind)
            .map(|grant| grant.permission.as_str())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let managed_ids = ledger
            .iter()
            .filter(|entry| entry.kind == kind)
            .map(|entry| entry.row_id)
            .collect::<Vec<_>>();
        rows.extend(
            read_permissions(
                &mut tx,
                kind,
                project_id,
                &target_ids,
                &permissions,
                &managed_ids,
            )
            .await?,
        );
        if kind == Kind::Team {
            editable_teams = available;
        }
    }

    validate_labels(&mut tx, project_id, desired).await?;
    let actions = reconcile(desired, &ledger, &rows)?;
    for entry in &actions.remove {
        if entry.kind == Kind::Team
            && rows.iter().any(|row| {
                row.row_id == entry.row_id
                    && row.kind == entry.kind
                    && row.target_id == entry.target_id
                    && !row.is_block
            })
            && !editable_teams.contains(&entry.target_id)
        {
            return Err(TARGET_UNAVAILABLE.to_owned());
        }
    }

    write_actions(tx, project_id, actor_id, &actions).await?;
    Ok(json!({
        "projectId": project_id,
        "created": actions.create.len(),
        "removed": actions.remove.len(),
        "unchanged": actions.unchanged,
    }))
}

fn database_error(error: sqlx::Error) -> String {
    if error
        .as_database_error()
        .and_then(|error| error.code())
        .as_deref()
        == Some("55P03")
    {
        return "Role policy coordination was interrupted. Retry the request.".to_owned();
    }
    // A SQL error can contain an ID, SQL fragment, or database detail. Return a fixed message.
    tracing::warn!("Community role policy database operation failed");
    "The role policy database operation failed.".to_owned()
}

async fn read_ledger(
    conn: &mut PgConnection,
    project_id: Uuid,
) -> Result<Vec<LedgerEntry>, String> {
    let records: Vec<(String, String, Uuid, Uuid)> = sqlx::query_as(
        r#"SELECT "key", "kind", "targetId", "rowId" FROM "CommunityRoleGrant"
           WHERE "projectId" = $1 ORDER BY "key" FOR UPDATE"#,
    )
    .bind(project_id)
    .fetch_all(conn)
    .await
    .map_err(database_error)?;
    records
        .into_iter()
        .map(|(key, kind, target_id, row_id)| {
            let kind = match kind.as_str() {
                "team" => Kind::Team,
                "apiKey" => Kind::ApiKey,
                _ => return Err("The role policy grant ledger is invalid.".to_owned()),
            };
            Ok(LedgerEntry {
                key,
                kind,
                target_id,
                row_id,
            })
        })
        .collect()
}

async fn available_targets(
    conn: &mut PgConnection,
    kind: Kind,
    project_id: Uuid,
    ids: &[Uuid],
) -> Result<BTreeSet<Uuid>, String> {
    if ids.is_empty() {
        return Ok(BTreeSet::new());
    }
    let query = match kind {
        Kind::Team => {
            r#"SELECT "_id" FROM "Team" WHERE "projectId" = $1 AND "_id" = ANY($2)
                          AND "deletedAt" IS NULL AND "isPermissionsEditable" IS TRUE
                          ORDER BY "_id" FOR SHARE"#
        }
        Kind::ApiKey => {
            r#"SELECT "_id" FROM "ApiKey" WHERE "projectId" = $1 AND "_id" = ANY($2)
                            AND "deletedAt" IS NULL ORDER BY "_id" FOR SHARE"#
        }
    };
    let found: Vec<Uuid> = sqlx::query_scalar(query)
        .bind(project_id)
        .bind(ids)
        .fetch_all(conn)
        .await
        .map_err(database_error)?;
    Ok(found.into_iter().collect())
}

async fn validate_labels(
    conn: &mut PgConnection,
    project_id: Uuid,
    desired: &Grants,
) -> Result<(), String> {
    let ids = desired
        .values()
        .flat_map(|grant| grant.label_ids.iter().copied())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    if ids.is_empty() {
        return Ok(());
    }
    let found: Vec<Uuid> = sqlx::query_scalar(
        r#"SELECT "_id" FROM "Label" WHERE "projectId" = $1 AND "_id" = ANY($2)
             AND "deletedAt" IS NULL ORDER BY "_id" FOR SHARE"#,
    )
    .bind(project_id)
    .bind(&ids)
    .fetch_all(conn)
    .await
    .map_err(database_error)?;
    if found.len() != ids.len() {
        return Err(LABEL_UNAVAILABLE.to_owned());
    }
    Ok(())
}

async fn read_permissions(
    conn: &mut PgConnection,
    kind: Kind,
    project_id: Uuid,
    targets: &[Uuid],
    permissions: &[&str],
    managed_ids: &[Uuid],
) -> Result<Vec<PermissionRow>, String> {
    if targets.is_empty() {
        return Ok(Vec::new());
    }
    let (table, target, role_ref, label_table, label_ref, scope) = match kind {
        Kind::Team => (
            "TeamPermission",
            "teamId",
            "teamCustomRoleId",
            "TeamPermissionLabel",
            "teamPermissionId",
            "p.scope",
        ),
        Kind::ApiKey => (
            "ApiKeyPermission",
            "apiKeyId",
            "apiKeyCustomRoleId",
            "ApiKeyPermissionLabel",
            "apiKeyPermissionId",
            "NULL::text",
        ),
    };
    // These identifiers are selected exclusively from the two fixed database models above.
    let query = format!(
        r#"SELECT p."_id", p."{target}", p.permission, {scope}, p."isBlockPermission",
                  ARRAY(SELECT l."labelId" FROM "{label_table}" l WHERE l."{label_ref}" = p."_id")
           FROM "{table}" p
           WHERE p."projectId" = $1 AND p."deletedAt" IS NULL AND p."{target}" IS NOT NULL
             AND p."{role_ref}" IS NULL AND p."customRoleId" IS NULL AND p."customRolePermissionId" IS NULL
             AND ((p."{target}" = ANY($2) AND p.permission = ANY($3)) OR p."_id" = ANY($4))
           ORDER BY p."_id" FOR UPDATE OF p"#,
    );
    type PermissionRecord = (Uuid, Uuid, String, Option<String>, bool, Vec<Uuid>);
    let records: Vec<PermissionRecord> = sqlx::query_as(sqlx::AssertSqlSafe(query))
        .bind(project_id)
        .bind(targets)
        .bind(permissions)
        .bind(managed_ids)
        .fetch_all(conn)
        .await
        .map_err(database_error)?;
    Ok(records
        .into_iter()
        .map(
            |(row_id, target_id, permission, scope, is_block, label_ids)| PermissionRow {
                row_id,
                kind,
                target_id,
                permission,
                scope,
                is_block,
                label_ids: label_ids.into_iter().collect(),
            },
        )
        .collect())
}

async fn write_actions(
    mut tx: sqlx::Transaction<'_, sqlx::Postgres>,
    project_id: Uuid,
    actor_id: Uuid,
    actions: &Reconciliation<'_>,
) -> Result<(), String> {
    let mut removed_teams = Vec::new();
    let mut removed_keys = Vec::new();
    let mut added_teams = Vec::new();
    let mut added_keys = Vec::new();
    for entry in &actions.remove {
        let remove = match entry.kind {
            Kind::Team => {
                r#"UPDATE "TeamPermission" SET "deletedAt" = now(), "updatedAt" = now(), version = version + 1,
                              "lastModifiedAt" = now(), "lastModifiedByActorType" = 'User',
                              "lastModifiedByActorId" = $4, "lastModifiedByUserId" = $4
                            WHERE "_id" = $1 AND "projectId" = $2 AND "teamId" = $3
                              AND NOT "isBlockPermission" AND "deletedAt" IS NULL
                              AND "teamCustomRoleId" IS NULL AND "customRoleId" IS NULL AND "customRolePermissionId" IS NULL"#
            }
            Kind::ApiKey => {
                r#"UPDATE "ApiKeyPermission" SET "deletedAt" = now(), "updatedAt" = now(), version = version + 1,
                                "lastModifiedAt" = now(), "lastModifiedByActorType" = 'User',
                                "lastModifiedByActorId" = $4, "lastModifiedByUserId" = $4
                              WHERE "_id" = $1 AND "projectId" = $2 AND "apiKeyId" = $3
                                AND NOT "isBlockPermission" AND "deletedAt" IS NULL
                                AND "apiKeyCustomRoleId" IS NULL AND "customRoleId" IS NULL AND "customRolePermissionId" IS NULL"#
            }
        };
        let changed = sqlx::query(remove)
            .bind(entry.row_id)
            .bind(project_id)
            .bind(entry.target_id)
            .bind(actor_id)
            .execute(&mut *tx)
            .await
            .map_err(database_error)?;
        if changed.rows_affected() != 0 {
            match entry.kind {
                Kind::Team => removed_teams.push(entry.row_id),
                Kind::ApiKey => removed_keys.push(entry.row_id),
            }
        }
    }
    let old_keys: Vec<_> = actions
        .remove
        .iter()
        .map(|entry| entry.key.as_str())
        .collect();
    sqlx::query(r#"DELETE FROM "CommunityRoleGrant" WHERE "projectId" = $1 AND "key" = ANY($2)"#)
        .bind(project_id)
        .bind(&old_keys)
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;

    for &(key, grant) in &actions.create {
        let row_id = Uuid::new_v4();
        match grant.kind {
            Kind::Team => added_teams.push(row_id),
            Kind::ApiKey => added_keys.push(row_id),
        }
        let create = match grant.kind {
            Kind::Team => {
                r#"WITH permission_row AS (
                    INSERT INTO "TeamPermission"
                        ("_id", "projectId", "teamId", permission, scope, version,
                         "createdByUserId", "createdByActorId", "createdByActorType")
                    VALUES ($1, $2, $3, $4, $7, 1, $5, $5, 'User') RETURNING "_id"
                )
                INSERT INTO "TeamPermissionLabel" ("teamPermissionId", "labelId")
                SELECT permission_row."_id", label.id FROM permission_row CROSS JOIN unnest($6::uuid[]) AS label(id)"#
            }
            Kind::ApiKey => {
                r#"WITH permission_row AS (
                    INSERT INTO "ApiKeyPermission"
                        ("_id", "projectId", "apiKeyId", permission, version,
                         "createdByUserId", "createdByActorId", "createdByActorType")
                    VALUES ($1, $2, $3, $4, 1, $5, $5, 'User') RETURNING "_id"
                )
                INSERT INTO "ApiKeyPermissionLabel" ("apiKeyPermissionId", "labelId")
                SELECT permission_row."_id", label.id FROM permission_row CROSS JOIN unnest($6::uuid[]) AS label(id)"#
            }
        };
        let labels: Vec<_> = grant.label_ids.iter().copied().collect();
        let query = sqlx::query(create)
            .bind(row_id)
            .bind(project_id)
            .bind(grant.target_id)
            .bind(&grant.permission)
            .bind(actor_id)
            .bind(&labels);
        let query = match grant.kind {
            Kind::Team => query.bind(grant.scope.name()),
            Kind::ApiKey => query,
        };
        query.execute(&mut *tx).await.map_err(database_error)?;
        let kind = match grant.kind {
            Kind::Team => "team",
            Kind::ApiKey => "apiKey",
        };
        sqlx::query(
            r#"INSERT INTO "CommunityRoleGrant" ("projectId", "key", "kind", "targetId", "rowId")
               VALUES ($1, $2, $3, $4, $5)"#,
        )
        .bind(project_id)
        .bind(key)
        .bind(kind)
        .bind(grant.target_id)
        .bind(row_id)
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;
    }
    // Notify only after the permission rows and the ownership ledger agree.
    tx.commit().await.map_err(database_error)?;
    ou_db_pg::announce_delete("TeamPermission", &removed_teams, project_id).await;
    ou_db_pg::announce_delete("ApiKeyPermission", &removed_keys, project_id).await;
    ou_db_pg::announce_insert("TeamPermission", &added_teams).await;
    ou_db_pg::announce_insert("ApiKeyPermission", &added_keys).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const PROJECT: Uuid = Uuid::from_u128(1);
    const TEAM: Uuid = Uuid::from_u128(2);
    const LABEL_A: Uuid = Uuid::from_u128(3);
    const LABEL_B: Uuid = Uuid::from_u128(4);

    fn plan(roles: Value) -> Result<Grants, String> {
        let policy = json!({ (PROJECT.to_string()): roles }).to_string();
        grants_for_project(Some(&policy), PROJECT)
    }

    fn team_role(name: &str, scope: &str, labels: &[Uuid]) -> Value {
        json!({
            "name": name,
            "teamIds": [TEAM],
            "permissions": [{"permission": "MonitorViewer", "scope": scope, "labelIds": labels}],
        })
    }

    #[test]
    fn label_union_reuses_the_node_ledger_key() -> Result<(), String> {
        let left = team_role("Office", "Labels", &[LABEL_B, LABEL_B]);
        let right = team_role("Remote", "Labels", &[LABEL_A]);
        let planned = plan(json!([left, right]))?;
        assert_eq!(planned, plan(json!([right, left]))?);
        assert_eq!(planned.len(), 1);
        assert!(planned
            .contains_key("97342b1d6eb13748bad3e91bc66108286e9b4572779fab8e70e8f51ffaf06dd3"));

        let all = team_role("Every monitor", "All", &[]);
        let planned = plan(json!([right, all, left]))?;
        assert_eq!(
            planned.values().next().map(|grant| grant.scope),
            Some(Scope::All)
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_roles_and_unscopable_permissions() {
        let owned_api_key = json!([{
            "name": "Key readers", "apiKeyIds": [TEAM],
            "permissions": [{"permission": "MonitorViewer", "scope": "Owned"}],
        }]);
        assert_eq!(
            plan(owned_api_key).err().as_deref(),
            Some("Owned permissions require a team assignment.")
        );
        let owner = json!([{"name": "Owners from policy", "permissions": [{"permission": "ProjectOwner"}]}]);
        assert_eq!(
            plan(owner).err().as_deref(),
            Some(ou_db_pg::grant_ceiling::PROJECT_OWNER_NOT_IN_A_CUSTOM_ROLE_MESSAGE)
        );
        let admin = json!([{"name": "Admin from policy", "permissions": [{"permission": "ProjectAdmin", "scope": "Owned"}]}]);
        assert!(plan(admin).is_err());
        assert!(plan(json!([
            team_role("Policy", "Owned", &[]),
            team_role("Other", "Labels", &[LABEL_A])
        ]))
        .is_err());
        assert_eq!(
            plan(json!([team_role("project\u{feff}ADMIN", "All", &[])]))
                .err()
                .as_deref(),
            Some("Choose a unique custom role name.")
        );
        assert!(plan(json!([
            team_role("Remote  support", "All", &[]),
            team_role(" REMOTE support ", "All", &[])
        ]))
        .is_err());
    }

    #[test]
    fn manual_grants_are_never_adopted_or_removed() -> Result<(), String> {
        let desired = plan(json!([team_role("Custom", "Labels", &[LABEL_A])]))?;
        let (key, grant) = desired.first_key_value().ok_or("expected grant")?;
        let manual_id = Uuid::from_u128(12);
        let mut row = PermissionRow {
            row_id: manual_id,
            kind: grant.kind,
            target_id: grant.target_id,
            permission: grant.permission.clone(),
            scope: Some("Labels".to_owned()),
            is_block: false,
            label_ids: grant.label_ids.clone(),
        };
        let matching = reconcile(&desired, &[], std::slice::from_ref(&row))?;
        assert_eq!(matching.unchanged, 1);
        assert!(matching.create.is_empty());
        assert!(matching.remove.is_empty());

        row.label_ids.insert(LABEL_B);
        assert_eq!(
            reconcile(&desired, &[], std::slice::from_ref(&row))
                .err()
                .as_deref(),
            Some(MANUAL_CONFLICT)
        );
        row.is_block = true;
        assert!(reconcile(&desired, &[], std::slice::from_ref(&row)).is_err());

        let ledger = [LedgerEntry {
            key: key.to_owned(),
            kind: grant.kind,
            row_id: Uuid::from_u128(13),
            target_id: grant.target_id,
        }];
        let revoke_all = plan(json!([]))?;
        let revocation = reconcile(&revoke_all, &ledger, &[row])?;
        assert_eq!(revocation.remove, [&ledger[0]]);
        Ok(())
    }

    #[tokio::test]
    async fn policy_writes_and_ledger_roll_back_together() -> Result<(), Box<dyn std::error::Error>>
    {
        let (_db, pool) = ou_testkit::or_skip!(ou_db_pg::testing::fresh_pool().await?);
        let actor = Uuid::from_u128(5);
        sqlx::query(
            r#"INSERT INTO "User" ("_id", version, slug, email)
                       VALUES ($1, 1, 'policy-actor', 'policy-actor@example.test')"#,
        )
        .bind(actor)
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"INSERT INTO "Project" ("_id", version, name, slug)
                       VALUES ($1, 1, 'Test project', 'test-project')"#,
        )
        .bind(PROJECT)
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"INSERT INTO "Team" ("_id", "projectId", version, name, slug)
                       VALUES ($1, $2, 1, 'Test team', 'test-team')"#,
        )
        .bind(TEAM)
        .bind(PROJECT)
        .execute(&pool)
        .await?;
        sqlx::query(
            r#"INSERT INTO "Label" ("_id", "projectId", version, name, slug, color)
                       VALUES ($1, $2, 1, 'Test label', 'test-label', '#2468ac')"#,
        )
        .bind(LABEL_A)
        .bind(PROJECT)
        .execute(&pool)
        .await?;

        let previous = plan(json!([team_role("Original", "Labels", &[LABEL_A])]))?;
        assert_eq!(
            apply_grants(&pool, PROJECT, actor, &previous).await?["created"],
            1
        );
        let first = apply_grants(&pool, PROJECT, actor, &previous).await?;
        assert_eq!(
            first,
            json!({"projectId": PROJECT, "created": 0, "removed": 0, "unchanged": 1})
        );

        // Force a failure in the replacement insert after the old grant and ledger were retired.
        sqlx::query(r#"ALTER TABLE "TeamPermission" ADD CHECK (scope != 'Owned')"#)
            .execute(&pool)
            .await?;
        let replacement = plan(json!([team_role("Replacement", "Owned", &[])]))?;
        assert_eq!(
            apply_grants(&pool, PROJECT, actor, &replacement)
                .await
                .err()
                .as_deref(),
            Some("The role policy database operation failed.")
        );
        assert_eq!(apply_grants(&pool, PROJECT, actor, &previous).await?, first);

        let withdrawn = apply_grants(&pool, PROJECT, actor, &Grants::new()).await?;
        assert_eq!(withdrawn["removed"], 1);
        let active: i64 = sqlx::query_scalar(
            r#"SELECT count(*) FROM "TeamPermission" WHERE "projectId" = $1 AND "deletedAt" IS NULL"#,
        )
        .bind(PROJECT).fetch_one(&pool).await?;
        assert_eq!(active, 0);
        Ok(())
    }
}
