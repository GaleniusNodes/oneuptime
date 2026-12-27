use std::collections::{BTreeSet, HashSet};

use ou_auth::member_set_up::put_in_teams_on;
use ou_db_pg::Slug;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use super::super::config::Target;
use super::super::protocol::{email_of, ResourceData, MAX_GROUP_MEMBERS};
use super::super::Problem;
use super::Work;

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct GrantData {
    user_id: Uuid,
    team_id: Uuid,
    account_id: Uuid,
}

pub(super) struct Grant {
    id: Uuid,
    membership: Option<Uuid>,
    data: GrantData,
}

type GrantRow = (Uuid, Option<Uuid>, Value);

impl Grant {
    fn from_row((id, membership, data): GrantRow) -> Result<Self, Problem> {
        let data = serde_json::from_value(data).map_err(|_| Problem::internal())?;
        Ok(Self {
            id,
            membership,
            data,
        })
    }
}

/// A membership can be removed only if it still has the same project, team, and account
/// as the grant made by this connection.
pub(super) struct Removal {
    pub(super) membership: Uuid,
    pub(super) team: Uuid,
    pub(super) account: Uuid,
}

impl Work<'_> {
    pub(super) async fn apply_project_user(
        &mut self,
        user: Uuid,
        subject: Option<Uuid>,
        data: &ResourceData,
    ) -> Result<Option<Uuid>, Problem> {
        let Target::Project {
            members_team_id, ..
        } = self.target
        else {
            return Err(Problem::internal());
        };
        let grants = self.grants("userId", user).await?;
        if data.attributes.get("active") == Some(&Value::Bool(false)) {
            for grant in grants {
                self.remove_grant(grant).await?;
            }
            return Ok(subject);
        }

        let email = email_of(&data.attributes)?;
        let account = self.account(subject, &email, data).await?;
        let mut teams = BTreeSet::from([*members_team_id]);
        let groups: Vec<(Uuid, String)> = sqlx::query_as(
            r#"SELECT "subjectId", "attributes" ->> 'displayName'
               FROM "CommunityScimResource"
               WHERE "connection" = $1 AND "kind" = 'Group'
                 AND "subjectId" IS NOT NULL AND ("attributes" -> 'members') ? $2::text"#,
        )
        .bind(self.scope)
        .bind(user.to_string())
        .fetch_all(&mut *self.conn)
        .await?;
        teams.extend(groups.into_iter().filter_map(|(team, name)| {
            (self.configured_team(&name) == Some(team)).then_some(team)
        }));

        for grant in grants {
            if !teams.contains(&grant.data.team_id) {
                self.remove_grant(grant).await?;
            }
        }
        let mut created = Vec::new();
        for team in teams {
            if let Some(membership) = self.ensure_grant(user, account, team).await? {
                created.push(membership);
            }
        }
        put_in_teams_on(self.conn, self.project, account, &created).await?;
        Ok(Some(account))
    }

    async fn account(
        &mut self,
        subject: Option<Uuid>,
        email: &str,
        data: &ResourceData,
    ) -> Result<Uuid, Problem> {
        let existing = self.find_account(email).await?;
        if subject.is_some() && subject != existing {
            return Err(Problem::conflict(
                "The provisioned email has a different account.",
            ));
        }
        if let Some(existing) = existing {
            return Ok(existing);
        }
        let id = Uuid::new_v4();
        let name = data
            .attributes
            .get("displayName")
            .and_then(Value::as_str)
            .map(|name| name.chars().take(50).collect::<String>());
        let slug = Slug::get_slug(name.as_deref().unwrap_or(email), Some(100));
        let (salt, password) = super::side_effects::random_password(self.service).await?;
        let inserted: Option<Uuid> = sqlx::query_scalar(
            r#"INSERT INTO "User" ("_id", "version", "name", "email", "slug", "password",
                                   "passwordSalt", "isPasswordGenerated", "isEmailVerified")
               VALUES ($1, 1, $2, $3, $4, $5, $6, true, false)
               ON CONFLICT ("email") DO NOTHING RETURNING "_id""#,
        )
        .bind(id)
        .bind(name)
        .bind(email)
        .bind(slug)
        .bind(password)
        .bind(salt)
        .fetch_optional(&mut *self.conn)
        .await?;
        if inserted.is_some() {
            self.effects.created.push(("User", id));
            return Ok(id);
        }
        // Another project, an invitation, or a signup can make this global account first.
        self.find_account(email).await?.ok_or_else(|| {
            Problem::unique("A resource with that name or external ID already exists.")
        })
    }

    async fn find_account(&mut self, email: &str) -> Result<Option<Uuid>, Problem> {
        Ok(sqlx::query_scalar(
            r#"SELECT "_id" FROM "User" WHERE "email" = $1 AND "deletedAt" IS NULL FOR SHARE"#,
        )
        .bind(email)
        .fetch_optional(&mut *self.conn)
        .await?)
    }

    pub(super) async fn apply_group(&mut self, team: Uuid, ids: &[Uuid]) -> Result<(), Problem> {
        if ids.len() > MAX_GROUP_MEMBERS {
            return Err(Problem::bad(
                "The group membership limit was exceeded.",
                "invalidValue",
            ));
        }
        let users: Vec<(Uuid, Option<Uuid>, Option<bool>)> = sqlx::query_as(
            r#"SELECT "id", "subjectId", ("attributes" -> 'active') = 'true'::jsonb
               FROM "CommunityScimResource"
               WHERE "connection" = $1 AND "kind" = 'User' AND "id" = ANY($2)
               ORDER BY "id""#,
        )
        .bind(self.scope)
        .bind(ids)
        .fetch_all(&mut *self.conn)
        .await?;
        if users.len() != ids.len() {
            return Err(Problem::bad(
                "A group member is outside this provisioning connection.",
                "invalidValue",
            ));
        }
        let desired: HashSet<Uuid> = users
            .iter()
            .filter_map(|(id, _, active)| (*active == Some(true)).then_some(*id))
            .collect();
        for grant in self.grants("teamId", team).await? {
            if !desired.contains(&grant.data.user_id) {
                self.remove_grant(grant).await?;
            }
        }
        for (user, account, _) in users {
            let Some(account) = account.filter(|_| desired.contains(&user)) else {
                continue;
            };
            if let Some(membership) = self.ensure_grant(user, account, team).await? {
                put_in_teams_on(self.conn, self.project, account, &[membership]).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn grants(
        &mut self,
        attribute: &'static str,
        id: Uuid,
    ) -> Result<Vec<Grant>, Problem> {
        sqlx::query_as::<_, GrantRow>(
            r#"SELECT "id", "subjectId", "attributes" FROM "CommunityScimResource"
               WHERE "connection" = $1 AND "kind" = 'Grant' AND ("attributes" ->> $2::text) = $3
               ORDER BY "id""#,
        )
        .bind(self.scope)
        .bind(attribute)
        .bind(id.to_string())
        .fetch_all(&mut *self.conn)
        .await?
        .into_iter()
        .map(Grant::from_row)
        .collect()
    }

    async fn ensure_grant(
        &mut self,
        user: Uuid,
        account: Uuid,
        team: Uuid,
    ) -> Result<Option<Uuid>, Problem> {
        self.require_team(team).await?;
        let name = format!("{user}:{team}");
        let grant = sqlx::query_as::<_, GrantRow>(
            r#"SELECT "id", "subjectId", "attributes" FROM "CommunityScimResource"
               WHERE "connection" = $1 AND "kind" = 'Grant' AND "name" = $2"#,
        )
        .bind(self.scope)
        .bind(&name)
        .fetch_optional(&mut *self.conn)
        .await?
        .map(Grant::from_row)
        .transpose()?;

        let existing: Option<(Uuid, bool)> = sqlx::query_as(
            r#"SELECT "_id", "hasAcceptedInvitation" FROM "TeamMember"
               WHERE "projectId" = $1 AND "teamId" = $2 AND "userId" = $3 AND "deletedAt" IS NULL
               ORDER BY "hasAcceptedInvitation", ("_id" = $4) DESC NULLS LAST, "_id" LIMIT 1 FOR SHARE"#,
        )
        .bind(self.project)
        .bind(team)
        .bind(account)
        .bind(grant.as_ref().and_then(|grant| grant.membership))
        .fetch_optional(&mut *self.conn)
        .await?;

        if let Some((id, accepted)) = existing {
            if !accepted {
                return Err(Problem::conflict(
                    "An existing team invitation needs to be accepted or removed before provisioning.",
                ));
            }
            if let Some(grant) = grant.filter(|grant| grant.membership != Some(id)) {
                // A manual or independently replaced membership is never owned by SCIM.
                self.delete_grant_row(grant.id).await?;
            }
            return Ok(None);
        }
        let account_exists: bool = sqlx::query_scalar(
            r#"SELECT EXISTS (SELECT 1 FROM "User" WHERE "_id" = $1 AND "deletedAt" IS NULL FOR SHARE)"#,
        ).bind(account).fetch_one(&mut *self.conn).await?;
        if !account_exists {
            return Err(Problem::conflict(
                "The provisioned email has a different account.",
            ));
        }
        let id = grant.map_or_else(Uuid::new_v4, |grant| grant.id);
        // Existing grant rows from interrupted Node writes can point at a missing or soft-deleted
        // membership. Create a fresh membership and replace the recorded ID atomically.
        let membership = Uuid::new_v4();
        sqlx::query(
            r#"INSERT INTO "TeamMember" ("_id", "version", "projectId", "teamId", "userId",
                                         "hasAcceptedInvitation", "invitationAcceptedAt")
               VALUES ($1, 1, $2, $3, $4, true, now())"#,
        )
        .bind(membership)
        .bind(self.project)
        .bind(team)
        .bind(account)
        .execute(&mut *self.conn)
        .await?;

        let data = GrantData {
            user_id: user,
            team_id: team,
            account_id: account,
        };
        sqlx::query(
            r#"INSERT INTO "CommunityScimResource" ("connection", "id", "kind", "name", "attributes", "subjectId")
               VALUES ($1, $2, 'Grant', $3, $4, $5)
               ON CONFLICT ("connection", "id") DO UPDATE SET "subjectId" = EXCLUDED."subjectId",
                   "attributes" = EXCLUDED."attributes", "updatedAt" = clock_timestamp()
               WHERE "CommunityScimResource"."kind" = 'Grant'"#,
        ).bind(self.scope).bind(id).bind(name).bind(json!(data)).bind(membership).execute(&mut *self.conn).await?;
        self.effects.created.push(("TeamMember", membership));
        Ok(Some(membership))
    }

    pub(super) async fn remove_grant(&mut self, grant: Grant) -> Result<(), Problem> {
        if let Some(membership) = grant.membership {
            self.effects.removals.push(Removal {
                membership,
                team: grant.data.team_id,
                account: grant.data.account_id,
            });
        }
        self.delete_grant_row(grant.id).await
    }

    async fn delete_grant_row(&mut self, id: Uuid) -> Result<(), Problem> {
        sqlx::query(r#"DELETE FROM "CommunityScimResource" WHERE "connection" = $1 AND "kind" = 'Grant' AND "id" = $2"#)
            .bind(self.scope).bind(id).execute(&mut *self.conn).await?;
        Ok(())
    }
}
