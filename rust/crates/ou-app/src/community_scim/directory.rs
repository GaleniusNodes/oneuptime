use chrono::{DateTime, Utc};
use ou_db_pg::PgService;
use serde_json::Value;
use sqlx::{PgConnection, PgPool, Postgres, QueryBuilder, Transaction};
use uuid::Uuid;

use super::config::Target;
use super::protocol::{
    apply_patch, email_of, Filter, FilterAttribute, Kind, Resource, ResourceData,
};
use super::Problem;

mod grants;
mod side_effects;

use side_effects::Effects;

// Keep the projection in ResourceRow order for both SELECT and RETURNING.
macro_rules! resource_sql {
    ($prefix:literal, $suffix:literal $(,)?) => {
        concat!(
            $prefix,
            r#""id", "name", "externalId", "subjectId", "attributes", "createdAt", "updatedAt""#,
            $suffix
        )
    };
}

type ResourceRow = (
    Uuid,
    String,
    Option<String>,
    Option<Uuid>,
    Value,
    DateTime<Utc>,
    DateTime<Utc>,
);

#[derive(Clone, Copy)]
pub(super) enum Mutation {
    Create,
    Replace(Uuid),
    Patch(Uuid),
    Delete(Uuid),
}

impl Mutation {
    fn id(self) -> Option<Uuid> {
        match self {
            Self::Create => None,
            Self::Replace(id) | Self::Patch(id) | Self::Delete(id) => Some(id),
        }
    }
}

pub(super) struct Directory<'a> {
    service: &'a PgService,
    target: &'a Target,
    scope: String,
}

struct Work<'a> {
    conn: &'a mut PgConnection,
    scope: &'a str,
    target: &'a Target,
    project: Uuid,
    effects: &'a mut Effects,
    service: &'a PgService,
}

impl<'a> Directory<'a> {
    pub(super) fn new(service: &'a PgService, target: &'a Target, key: &str) -> Self {
        Self {
            service,
            target,
            scope: target.scope(key),
        }
    }

    fn pool(&self) -> Result<&PgPool, Problem> {
        self.service.primary_pool().ok_or_else(Problem::unavailable)
    }

    async fn target_project(&self, conn: &mut PgConnection, write: bool) -> Result<Uuid, Problem> {
        let (sql, id, conditions, message) = match *self.target {
            Target::Project { project_id, .. } => (
                r#"SELECT "_id" FROM "Project" WHERE "_id" = "#,
                project_id,
                r#" AND "deletedAt" IS NULL AND NOT "isBlocked""#,
                "The provisioning project is unavailable.",
            ),
            Target::StatusPage(page) => (
                r#"SELECT "projectId" FROM "StatusPage" WHERE "_id" = "#,
                page,
                r#" AND "deletedAt" IS NULL AND NOT "isPublicStatusPage" AND NOT "isArchived""#,
                "The private status page is unavailable.",
            ),
        };
        let mut query = QueryBuilder::<Postgres>::new(sql);
        query.push_bind(id).push(conditions);
        if write {
            query.push(" FOR SHARE");
        }
        query
            .build_query_scalar::<Uuid>()
            .fetch_optional(conn)
            .await?
            .ok_or_else(|| Problem::not_found(message))
    }

    pub(super) async fn validate_target(&self) -> Result<(), Problem> {
        let mut connection = self.pool()?.acquire().await?;
        self.target_project(&mut connection, false).await?;
        Ok(())
    }

    async fn read_transaction(&self) -> Result<Transaction<'_, Postgres>, Problem> {
        let mut tx = self.pool()?.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await?;
        self.target_project(&mut tx, false).await?;
        Ok(tx)
    }

    pub(super) async fn read(&self, kind: Kind, id: Uuid) -> Result<Resource, Problem> {
        let mut tx = self.read_transaction().await?;
        let row = read_resource(&mut tx, &self.scope, kind, id).await?;
        tx.commit().await?;
        Ok(row)
    }

    pub(super) async fn list(
        &self,
        kind: Kind,
        start: i64,
        count: i64,
        filter: Option<&Filter>,
    ) -> Result<(Vec<Resource>, i64), Problem> {
        let mut tx = self.read_transaction().await?;
        let total: (i64,) = filtered("SELECT count(*)", &self.scope, kind, filter)
            .build_query_as()
            .fetch_one(&mut *tx)
            .await?;
        let rows: Vec<Resource> = if count == 0 || start > total.0 {
            Vec::new()
        } else {
            filtered(resource_sql!("SELECT ", ""), &self.scope, kind, filter)
                .push(r#" ORDER BY "id" OFFSET "#)
                .push_bind(start - 1)
                .push(" LIMIT ")
                .push_bind(count)
                .build_query_as::<ResourceRow>()
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .map(|row| resource(row, kind))
                .collect::<Result<_, _>>()?
        };
        tx.commit().await?;
        Ok((rows, total.0))
    }

    pub(super) async fn mutate(
        &self,
        kind: Kind,
        action: Mutation,
        body: Value,
    ) -> Result<Option<Resource>, Problem> {
        let mut tx = self.pool()?.begin().await?;
        sqlx::query("SET LOCAL lock_timeout = '5s'")
            .execute(&mut *tx)
            .await?;
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("community-scim:{}", self.scope))
            .execute(&mut *tx)
            .await?;
        let project = self.target_project(&mut tx, true).await?;
        let mut effects = Effects::default();
        let result = {
            let mut work = Work {
                conn: &mut tx,
                scope: &self.scope,
                target: self.target,
                project,
                effects: &mut effects,
                service: self.service,
            };
            work.apply(kind, action, body).await
        };
        let resource = match result {
            Ok(resource) => resource,
            Err(error) => {
                let _ = tx.rollback().await;
                effects.cancel(self.service).await;
                return Err(error);
            }
        };
        // A dropped connection during COMMIT has an unknown outcome. Keep any invitation
        // reservation so a retry cannot send a second invitation if this commit took effect.
        tx.commit().await?;
        effects
            .announce_committed_scim_changes(self.service, project)
            .await;
        Ok(resource)
    }
}

fn filtered(
    select: &'static str,
    scope: &str,
    kind: Kind,
    filter: Option<&Filter>,
) -> QueryBuilder<Postgres> {
    let mut query = QueryBuilder::new(select);
    query
        .push(r#" FROM "CommunityScimResource" WHERE "connection" = "#)
        .push_bind(scope)
        .push(r#" AND "kind" = "#)
        .push_bind(kind.name());
    if let Some(filter) = filter {
        let predicate = match filter.attribute {
            FilterAttribute::Name => r#" AND "name" = "#,
            FilterAttribute::Email => r#" AND "attributes" -> 'emails' -> 0 ->> 'value' = "#,
            FilterAttribute::ExternalId => r#" AND "externalId" = "#,
        };
        query.push(predicate).push_bind(filter.value.as_str());
    }
    query
}

fn resource(row: ResourceRow, kind: Kind) -> Result<Resource, Problem> {
    let (id, name, external_id, subject_id, attributes, created_at, updated_at) = row;
    let Value::Object(attributes) = attributes else {
        return Err(Problem::internal());
    };
    Ok(Resource {
        id,
        kind,
        subject_id,
        data: ResourceData {
            name,
            external_id,
            attributes,
        },
        created_at,
        updated_at,
    })
}

async fn read_resource(
    conn: &mut PgConnection,
    scope: &str,
    kind: Kind,
    id: Uuid,
) -> Result<Resource, Problem> {
    let row = sqlx::query_as::<_, ResourceRow>(resource_sql!(
        "SELECT ",
        r#" FROM "CommunityScimResource"
           WHERE "connection" = $1 AND "kind" = $2 AND "id" = $3"#,
    ))
    .bind(scope)
    .bind(kind.name())
    .bind(id)
    .fetch_optional(conn)
    .await?
    .ok_or_else(Problem::missing_resource)?;
    resource(row, kind)
}

impl Work<'_> {
    async fn apply(
        &mut self,
        kind: Kind,
        action: Mutation,
        body: Value,
    ) -> Result<Option<Resource>, Problem> {
        let previous = match action.id() {
            Some(id) => Some(read_resource(self.conn, self.scope, kind, id).await?),
            None => None,
        };
        if let (Mutation::Delete(_), Some(previous)) = (action, previous.as_ref()) {
            self.remove(previous).await?;
            self.flush_grant_removals().await?;
            return Ok(None);
        }
        let data = if let (Mutation::Patch(_), Some(previous)) = (action, previous.as_ref()) {
            kind.read(&apply_patch(previous, &body)?)?
        } else {
            kind.read(&body)?
        };
        let previous = if matches!(action, Mutation::Create) {
            self.existing_for_create(kind, &data).await?
        } else {
            previous
        };
        let saved = self.save(kind, previous.as_ref(), data).await?;
        self.flush_grant_removals().await?;
        Ok(Some(saved))
    }

    async fn existing_for_create(
        &mut self,
        kind: Kind,
        data: &ResourceData,
    ) -> Result<Option<Resource>, Problem> {
        let row = sqlx::query_as::<_, ResourceRow>(resource_sql!(
            "SELECT ",
            r#" FROM "CommunityScimResource"
               WHERE "connection" = $1 AND "kind" = $2 AND "name" = $3"#,
        ))
        .bind(self.scope)
        .bind(kind.name())
        .bind(&data.name)
        .fetch_optional(&mut *self.conn)
        .await?;
        if row.as_ref().is_some_and(|row| row.2 != data.external_id) {
            return Err(Problem::unique("A resource with that name already exists."));
        }
        row.map(|row| resource(row, kind)).transpose()
    }

    async fn save(
        &mut self,
        kind: Kind,
        previous: Option<&Resource>,
        data: ResourceData,
    ) -> Result<Resource, Problem> {
        let id = previous.map_or_else(Uuid::new_v4, |row| row.id);
        let subject = previous.and_then(|row| row.subject_id);
        let row = match kind {
            Kind::User => {
                if let Some(previous) = previous {
                    if email_of(&previous.data.attributes)? != email_of(&data.attributes)? {
                        return Err(Problem::bad(
                        "The provisioned account's email is immutable. Create a new user to replace it.",
                        "mutability",
                    ));
                    }
                }
                let subject = match self.target {
                    Target::Project { .. } => self.apply_project_user(id, subject, &data).await?,
                    Target::StatusPage(page) => self.apply_reader(*page, subject, &data).await?,
                };
                self.write_resource(kind, id, subject, data).await?
            }
            Kind::Group => {
                let name = data
                    .attributes
                    .get("displayName")
                    .and_then(Value::as_str)
                    .ok_or_else(Problem::internal)?;
                let team = self.configured_team(name).ok_or_else(|| {
                    Problem::bad("This group has no configured project team.", "invalidValue")
                })?;
                if subject.is_some_and(|subject| subject != team) {
                    return Err(Problem::bad(
                        "An existing group cannot be moved to another team.",
                        "mutability",
                    ));
                }
                self.require_team(team).await?;
                let ids: Vec<Uuid> = serde_json::from_value(
                    data.attributes
                        .get("members")
                        .cloned()
                        .ok_or_else(Problem::internal)?,
                )
                .map_err(|_| Problem::internal())?;
                self.apply_group(team, &ids).await?;
                self.write_resource(kind, id, Some(team), data).await?
            }
        };
        Ok(row)
    }

    async fn write_resource(
        &mut self,
        kind: Kind,
        id: Uuid,
        subject: Option<Uuid>,
        data: ResourceData,
    ) -> Result<Resource, Problem> {
        let row: ResourceRow = sqlx::query_as(resource_sql!(
            r#"INSERT INTO "CommunityScimResource" ("connection", "id", "kind", "name", "externalId", "attributes", "subjectId")
               VALUES ($1, $2, $3, $4, $5, $6, $7)
               ON CONFLICT ("connection", "id") DO UPDATE
               SET "name" = EXCLUDED."name", "externalId" = EXCLUDED."externalId",
                   "attributes" = EXCLUDED."attributes", "subjectId" = EXCLUDED."subjectId",
                   "updatedAt" = clock_timestamp()
               WHERE "CommunityScimResource"."kind" = EXCLUDED."kind"
               RETURNING "#, "",
        ))
        .bind(self.scope).bind(id).bind(kind.name()).bind(data.name).bind(data.external_id)
        .bind(Value::Object(data.attributes)).bind(subject).fetch_one(&mut *self.conn).await?;
        resource(row, kind)
    }

    async fn remove(&mut self, resource: &Resource) -> Result<(), Problem> {
        match (resource.kind, self.target) {
            (Kind::User, Target::StatusPage(page)) => {
                if let Some(subject) = resource.subject_id {
                    self.remove_reader(*page, subject).await?;
                }
            }
            (Kind::User, Target::Project { .. }) => {
                for grant in self.grants("userId", resource.id).await? {
                    self.remove_grant(grant).await?;
                }
                sqlx::query(
                    r#"UPDATE "CommunityScimResource"
                       SET "attributes" = jsonb_set("attributes", '{members}', ("attributes" -> 'members') - $2::text),
                           "updatedAt" = clock_timestamp()
                       WHERE "connection" = $1 AND "kind" = 'Group' AND ("attributes" -> 'members') ? $2::text"#,
                ).bind(self.scope).bind(resource.id.to_string()).execute(&mut *self.conn).await?;
            }
            (
                Kind::Group,
                Target::Project {
                    members_team_id, ..
                },
            ) => {
                if let Some(team) = resource.subject_id.filter(|team| team != members_team_id) {
                    for grant in self.grants("teamId", team).await? {
                        self.remove_grant(grant).await?;
                    }
                }
            }
            (Kind::Group, Target::StatusPage(_)) => return Err(Problem::internal()),
        }
        sqlx::query(r#"DELETE FROM "CommunityScimResource" WHERE "connection" = $1 AND "kind" = $2 AND "id" = $3"#)
            .bind(self.scope).bind(resource.kind.name()).bind(resource.id).execute(&mut *self.conn).await?;
        Ok(())
    }

    fn configured_team(&self, name: &str) -> Option<Uuid> {
        match self.target {
            Target::Project { groups, .. } => groups.get(name).copied(),
            Target::StatusPage(_) => None,
        }
    }

    async fn require_team(&mut self, team: Uuid) -> Result<(), Problem> {
        let found: Option<Uuid> = sqlx::query_scalar(
            r#"SELECT "_id" FROM "Team" WHERE "_id" = $1 AND "projectId" = $2 AND "deletedAt" IS NULL FOR SHARE"#,
        ).bind(team).bind(self.project).fetch_optional(&mut *self.conn).await?;
        found
            .map(|_| ())
            .ok_or_else(|| Problem::conflict("A configured project team is unavailable."))
    }
}
