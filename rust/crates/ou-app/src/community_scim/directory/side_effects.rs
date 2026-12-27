use chrono::{DateTime, Utc};
use ou_auth::crypto_tokens::PasswordHash;
use ou_db_pg::hooks::FailedStatement;
use ou_db_pg::{
    find_table, CreateBy, DbError, DeleteBy, HookContext, InteractionProps, OnCreate, OnDelete,
    PgService,
};
use serde_json::{json, Map, Value};
use uuid::Uuid;

use super::super::protocol::{email_of, ResourceData};
use super::super::Problem;
use super::grants::Removal;
use super::Work;

const READER: &str = "StatusPagePrivateUser";
const SESSION: &str = "StatusPagePrivateUserSession";
const MEMBERSHIP: &str = "TeamMember";

#[derive(Default)]
pub(super) struct Effects {
    pub(super) created: Vec<(&'static str, Uuid)>,
    pub(super) removals: Vec<Removal>,
    membership_deletes: Vec<(OnDelete, Vec<Uuid>)>,
    reader_created: Option<(Uuid, OnCreate)>,
    reader_removed: Option<Uuid>,
    sessions_revoked: Vec<Uuid>,
}

impl Effects {
    pub(super) async fn cancel(mut self, service: &PgService) {
        if let (Some((_, mut create)), Some(table), Some(hooks)) = (
            self.reader_created.take(),
            find_table(READER),
            service.hooks().get(READER),
        ) {
            hooks
                .on_create_error(
                    HookContext { service, table },
                    &DbError::Failed("Community SCIM transaction rolled back.".to_owned()),
                    Some(&mut create),
                    FailedStatement::write(true),
                )
                .await;
        }
    }

    pub(super) async fn announce_committed_scim_changes(
        mut self,
        service: &PgService,
        project: Uuid,
    ) {
        if let (Some(table), Some(hooks)) =
            (find_table(MEMBERSHIP), service.hooks().get(MEMBERSHIP))
        {
            for (mut delete, ids) in self.membership_deletes {
                if hooks
                    .on_delete_success(HookContext { service, table }, &mut delete, &ids)
                    .await
                    .is_err()
                {
                    tracing::warn!("Community SCIM could not finish membership cleanup.");
                }
                service.announce_delete(MEMBERSHIP, &ids, project).await;
            }
        } else {
            for (_, ids) in self.membership_deletes {
                service.announce_delete(MEMBERSHIP, &ids, project).await;
            }
        }

        for (table, id) in self.created {
            let Some(table) = find_table(table) else {
                continue;
            };
            if service
                .announce_create(
                    table,
                    id,
                    CreateBy::new(Map::new(), InteractionProps::root()),
                )
                .await
                .is_err()
            {
                tracing::warn!(
                    model = table.table_name,
                    "Community SCIM could not announce a new record."
                );
            }
        }

        if let Some((id, mut create)) = self.reader_created.take() {
            if let (Some(table), Some(hooks)) = (find_table(READER), service.hooks().get(READER)) {
                if hooks
                    .on_create_success(HookContext { service, table }, &mut create, Map::new())
                    .await
                    .is_err()
                {
                    tracing::warn!("Community SCIM could not finish a private reader invitation.");
                }
            }
            service.announce_insert(READER, &[id]).await;
        }
        if let Some(reader) = self.reader_removed {
            service
                .announce_update(
                    SESSION,
                    &self.sessions_revoked,
                    &["isRevoked", "revokedAt", "revokedReason"],
                )
                .await;
            service.announce_delete(READER, &[reader], project).await;
        }
    }
}

pub(super) async fn random_password(service: &PgService) -> Result<(String, String), Problem> {
    let secret = service.encryption_secret().to_owned();
    tokio::task::spawn_blocking(move || {
        let salt = PasswordHash::generate_salt();
        let password = format!("S1!a{}", PasswordHash::generate_salt());
        PasswordHash::hash(&password, &salt, &secret).map(|hash| (salt, hash))
    })
    .await
    .map_err(|_| Problem::internal())?
    .map_err(|_| Problem::internal())
}

impl Work<'_> {
    pub(super) async fn apply_reader(
        &mut self,
        page: Uuid,
        subject: Option<Uuid>,
        data: &ResourceData,
    ) -> Result<Option<Uuid>, Problem> {
        if data.attributes.get("active") == Some(&Value::Bool(false)) {
            if let Some(subject) = subject {
                self.remove_reader(page, subject).await?;
            }
            return Ok(None);
        }

        if let Some(subject) = subject {
            let previous: Option<Uuid> = sqlx::query_scalar(
                r#"SELECT "_id" FROM "StatusPagePrivateUser"
                   WHERE "_id" = $1 AND "statusPageId" = $2 AND "projectId" = $3
                     AND "deletedAt" IS NULL FOR SHARE"#,
            )
            .bind(subject)
            .bind(page)
            .bind(self.project)
            .fetch_optional(&mut *self.conn)
            .await?;
            if previous.is_some() {
                return Ok(previous);
            }
        }
        let email = email_of(&data.attributes)?;
        let existing: bool = sqlx::query_scalar(
            r#"SELECT EXISTS (SELECT 1 FROM "StatusPagePrivateUser"
               WHERE "statusPageId" = $1 AND "projectId" = $2 AND lower(email) = $3
                 AND "deletedAt" IS NULL)"#,
        )
        .bind(page)
        .bind(self.project)
        .bind(&email)
        .fetch_one(&mut *self.conn)
        .await?;
        if existing {
            return Err(Problem::conflict(
                "This user is already invited to this status page.",
            ));
        }

        let id = Uuid::new_v4();
        let (salt, password) = random_password(self.service).await?;
        let data = Map::from_iter([
            ("_id".to_owned(), json!(id)),
            ("projectId".to_owned(), json!(self.project)),
            ("statusPageId".to_owned(), json!(page)),
            ("email".to_owned(), json!(email)),
            ("password".to_owned(), json!(password)),
        ]);
        let create = OnCreate::new(CreateBy::new(data, InteractionProps::root()));
        let (_, create) = self.effects.reader_created.insert((id, create));
        if let (Some(table), Some(hooks)) = (find_table(READER), self.service.hooks().get(READER)) {
            // Use the ordinary invitation policy, suppression window and mail job. The SQL
            // above already checked the address and parent in this write's own transaction.
            hooks
                .on_create_permitted(
                    HookContext {
                        service: self.service,
                        table,
                    },
                    create,
                )
                .await?;
        }
        let token = create
            .create_by
            .data
            .get("resetPasswordToken")
            .and_then(Value::as_str);
        let expires = create
            .create_by
            .data
            .get("resetPasswordExpires")
            .and_then(Value::as_str)
            .map(str::parse::<DateTime<Utc>>)
            .transpose()
            .map_err(|_| Problem::internal())?;
        sqlx::query(
            r#"INSERT INTO "StatusPagePrivateUser"
               ("_id", "version", "projectId", "statusPageId", "email", "password", "passwordSalt",
                "resetPasswordToken", "resetPasswordExpires")
               VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8)"#,
        )
        .bind(id)
        .bind(self.project)
        .bind(page)
        .bind(email)
        .bind(password)
        .bind(salt)
        .bind(token)
        .bind(expires)
        .execute(&mut *self.conn)
        .await?;
        if let Some(job) = &create.job {
            job.queue_on(self.conn).await?;
        }
        Ok(Some(id))
    }

    pub(super) async fn remove_reader(&mut self, page: Uuid, subject: Uuid) -> Result<(), Problem> {
        let changed = sqlx::query(
            r#"UPDATE "StatusPagePrivateUser"
               SET "deletedAt" = now(), "updatedAt" = now(), "version" = "version" + 1,
                   "resetPasswordToken" = NULL, "resetPasswordExpires" = NULL,
                   "magicLinkToken" = NULL, "magicLinkExpires" = NULL
               WHERE "_id" = $1 AND "statusPageId" = $2 AND "projectId" = $3 AND "deletedAt" IS NULL"#,
        ).bind(subject).bind(page).bind(self.project).execute(&mut *self.conn).await?.rows_affected();
        if changed != 0 {
            self.effects.reader_removed = Some(subject);
            self.effects.sessions_revoked = sqlx::query_scalar(
                r#"UPDATE "StatusPagePrivateUserSession"
                   SET "isRevoked" = true, "revokedAt" = now(), "revokedReason" = 'User deleted',
                       "updatedAt" = now(), "version" = "version" + 1
                   WHERE "statusPagePrivateUserId" = $1 AND "statusPageId" = $2 AND "projectId" = $3
                     AND "deletedAt" IS NULL AND NOT "isRevoked"
                   RETURNING "_id""#,
            )
            .bind(subject)
            .bind(page)
            .bind(self.project)
            .fetch_all(&mut *self.conn)
            .await?;
        }
        Ok(())
    }

    pub(super) async fn flush_grant_removals(&mut self) -> Result<(), Problem> {
        let mut removals = std::mem::take(&mut self.effects.removals);
        removals.sort_unstable_by_key(|row| row.membership);
        for batch in removals.chunks(500) {
            self.remove_memberships(batch).await?;
        }
        Ok(())
    }

    async fn remove_memberships(&mut self, batch: &[Removal]) -> Result<(), Problem> {
        let ids: Vec<_> = batch.iter().map(|row| row.membership).collect();
        let teams: Vec<_> = batch.iter().map(|row| row.team).collect();
        let accounts: Vec<_> = batch.iter().map(|row| row.account).collect();

        let existing: Vec<Uuid> = sqlx::query_scalar(
            r#"SELECT m."_id" FROM "TeamMember" m
               JOIN unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS own(id, team, account)
                 ON (m."_id", m."teamId", m."userId") = (own.id, own.team, own.account)
               WHERE m."projectId" = $4 AND m."deletedAt" IS NULL"#,
        )
        .bind(&ids)
        .bind(&teams)
        .bind(&accounts)
        .bind(self.project)
        .fetch_all(&mut *self.conn)
        .await?;
        if existing.is_empty() {
            return Ok(());
        }
        let delete = DeleteBy::new(
            Map::from_iter([
                (
                    "_id".to_owned(),
                    json!({"_type":"Includes", "value":existing}),
                ),
                ("projectId".to_owned(), json!(self.project)),
            ]),
            InteractionProps::root(),
        );
        let on_delete = if let (Some(table), Some(hooks)) =
            (find_table(MEMBERSHIP), self.service.hooks().get(MEMBERSHIP))
        {
            hooks
                .on_before_delete(
                    HookContext {
                        service: self.service,
                        table,
                    },
                    delete,
                )
                .await?
        } else {
            OnDelete::new(delete)
        };
        // Same lock as the ordinary TeamMember deletion path. Even two different write paths
        // deleting the last two accepted members cannot both take the last member away.
        sqlx::query(
            r#"SELECT 1 FROM "Team" WHERE "_id" = ANY($1) AND "projectId" = $2
               AND "shouldHaveAtLeastOneMember" ORDER BY "_id" FOR NO KEY UPDATE"#,
        )
        .bind(&teams)
        .bind(self.project)
        .execute(&mut *self.conn)
        .await?;
        for read in &on_delete.delete_by.reads {
            read.before(self.conn).await?;
        }
        let removed: Vec<(Uuid, Uuid, bool)> = sqlx::query_as(
            r#"UPDATE "TeamMember" m
               SET "deletedAt" = now(), "updatedAt" = now(), "version" = m."version" + 1
               FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS own(id, team, account)
               WHERE (m."_id", m."teamId", m."userId") = (own.id, own.team, own.account)
                 AND m."projectId" = $4 AND m."deletedAt" IS NULL
               RETURNING m."_id", m."teamId", m."hasAcceptedInvitation""#,
        )
        .bind(ids)
        .bind(teams)
        .bind(accounts)
        .bind(self.project)
        .fetch_all(&mut *self.conn)
        .await?;
        let affected: Vec<Uuid> = removed
            .iter()
            .filter_map(|(_, team, accepted)| accepted.then_some(*team))
            .collect();
        let left_empty: bool = sqlx::query_scalar(
            r#"SELECT EXISTS (SELECT 1 FROM "Team" t
                  WHERE t."_id" = ANY($1) AND t."projectId" = $2 AND t."deletedAt" IS NULL
                    AND t."shouldHaveAtLeastOneMember"
                    AND NOT EXISTS (SELECT 1 FROM "TeamMember" m
                        WHERE m."teamId" = t."_id" AND m."projectId" = t."projectId"
                          AND m."deletedAt" IS NULL AND m."hasAcceptedInvitation"))"#,
        )
        .bind(affected)
        .bind(self.project)
        .fetch_one(&mut *self.conn)
        .await?;
        if left_empty {
            return Err(Problem::conflict(
                ou_domain_core::hooks::TEAM_MEMBER_ONE_MEMBER_REQUIRED_MESSAGE,
            ));
        }
        for read in &on_delete.delete_by.reads {
            read.after(self.conn).await?;
        }
        for job in &on_delete.delete_by.jobs {
            job.queue_on(self.conn).await?;
        }
        let removed = removed.into_iter().map(|(id, _, _)| id).collect();
        self.effects.membership_deletes.push((on_delete, removed));
        Ok(())
    }
}
