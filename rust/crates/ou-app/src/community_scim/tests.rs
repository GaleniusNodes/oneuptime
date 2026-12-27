use std::collections::BTreeMap;

use axum::body::{to_bytes, Body};
use axum::http::{Method, Request};
use ou_db_pg::{PgServiceConfig, SqlxPgExecutor};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tower::ServiceExt;

use super::config::parse_config;
use super::protocol::{apply_patch, ResourceData};
use super::*;

type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

const ONE: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";
const TWO: &str = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdef";
const BEARER: &str = "test-static-bearer-000000000000000000000";
const CLIENT: &str = "test-client-secret-000000000000000000000";
const PEPPER: &str = "a made-up test-only installation signing key";
const NOW_MS: i64 = 1_767_326_645_000;

fn digest(value: &str) -> String {
    hex::encode(Sha256::digest(value))
}

fn config_value() -> Value {
    json!({
        "workspace": {
            "kind": "status-page", "statusPageId": ONE, "tokenSha256": digest(BEARER),
            "oauthClient": { "id": "directory", "secretSha256": digest(CLIENT) }
        }
    })
}

#[test]
fn rejects_duplicate_credentials_and_targets_and_malformed_policy() -> TestResult {
    let mut raw = config_value();
    let mut copy = raw["workspace"].clone();
    copy["statusPageId"] = json!(TWO);
    raw["other"] = copy;
    assert!(matches!(
        parse_config(Some(&raw.to_string())),
        Err(ConfigError::ReusedTargetOrCredential)
    ));
    raw["other"]["tokenSha256"] = json!(digest("alternate"));
    raw["other"]["oauthClient"]["secretSha256"] = json!(digest("separate"));
    raw["other"]["statusPageId"] = json!(ONE);
    assert!(matches!(
        parse_config(Some(&raw.to_string())),
        Err(ConfigError::ReusedTargetOrCredential)
    ));
    raw["other"]["statusPageId"] = json!(TWO);
    raw["other"]["oauthClient"] = Value::Null;
    assert!(matches!(
        parse_config(Some(&raw.to_string())),
        Err(ConfigError::InvalidConnection)
    ));
    let project = json!({"workspace": {
        "kind": "project", "projectId": ONE, "membersTeamId": TWO, "groups": {"Staff": TWO},
        "tokenSha256": digest(BEARER)
    }});
    assert!(matches!(
        parse_config(Some(&project.to_string())),
        Err(ConfigError::ReusedTeam)
    ));
    Ok(())
}

#[test]
fn accepts_static_credentials_and_binds_oauth_to_the_connection_expiry_and_credentials(
) -> TestResult {
    let config = parse_config(Some(&config_value().to_string()))?;
    let connection = config.get("workspace").ok_or("missing connection")?;
    assert!(connection.accepts_bearer(
        Some(&format!("bEaReR {BEARER}")),
        "workspace",
        PEPPER,
        NOW_MS
    ));
    assert!(!connection.accepts_bearer(
        Some(&format!("Bearer  {BEARER}")),
        "workspace",
        PEPPER,
        NOW_MS
    ));
    assert!(connection.accepts_client_secret("directory", CLIENT));
    assert!(!connection.accepts_client_secret("other", CLIENT));
    assert!(!connection.accepts_client_secret("directory", BEARER));
    let token = connection
        .issue_token("workspace", PEPPER, NOW_MS)
        .ok_or("missing token")?;
    // Produced by the Node endpoint's JSON.stringify and createHmac calls.
    assert_eq!(
        token,
        "galenius-scim.1767330245000.p1L8NvBze4LSHCGhaQsL-H4bHqOk5EBv8drfnGeMqsc"
    );
    let header = format!("Bearer {token}");
    assert!(connection.accepts_bearer(Some(&header), "workspace", PEPPER, NOW_MS));
    assert!(!connection.accepts_bearer(Some(&header), "other", PEPPER, NOW_MS));
    assert!(!connection.accepts_bearer(Some(&header), "workspace", PEPPER, NOW_MS + 3_600_000));
    let mut config = config_value();
    config["workspace"]["oauthClient"]["secretSha256"] = json!(digest("rotated"));
    let changed = parse_config(Some(&config.to_string()))?;
    let changed = changed
        .get("workspace")
        .ok_or("missing rotated connection")?;
    assert!(!changed.accepts_bearer(Some(&header), "workspace", PEPPER, NOW_MS));
    Ok(())
}

fn resource(
    kind: Kind,
    data: ResourceData,
) -> Result<Resource, Box<dyn std::error::Error + Send + Sync>> {
    let now = chrono::DateTime::from_timestamp_millis(NOW_MS).ok_or("invalid fixed test time")?;
    Ok(Resource {
        kind,
        data,
        created_at: now,
        updated_at: now,
        id: ONE.parse()?,
        subject_id: Some(TWO.parse()?),
    })
}

#[test]
fn patch_projects_only_scim_attributes_and_applies_group_deltas_once() -> TestResult {
    let user = resource(
        Kind::User,
        Kind::User.read(&json!({"userName": "Alice@example.com"}))?,
    )?;
    let patch = apply_patch(
        &user,
        &json!({"Operations": [
            {"op":"replace","value":{"active":false,"isMasterAdmin":true}},
            {"op":"add","path":"NAME.givenName","value":" Alice "},
        ]}),
    )?;
    let user = resource(Kind::User, Kind::User.read(&patch)?)?;
    let projected = render(&user, "/Users/id");
    assert_eq!(projected["active"], false);
    assert_eq!(projected["name"]["givenName"], "Alice");
    assert_eq!(projected["emails"][0]["value"], "alice@example.com");
    assert!(projected.get("subjectId").is_none());
    assert!(projected.get("isMasterAdmin").is_none());

    let group = resource(
        Kind::Group,
        Kind::Group.read(&json!({
            "displayName": "Staff", "members": [{"value":ONE}]
        }))?,
    )?;
    let patch = apply_patch(
        &group,
        &json!({"Operations": [
            {"op":"add","path":"members","value":[{"value":TWO},{"value":TWO}]},
            {"op":"remove","path":format!("members[value eq \"{ONE}\"]")},
        ]}),
    )?;
    let group = resource(Kind::Group, Kind::Group.read(&patch)?)?;
    assert_eq!(
        render(&group, "/Groups/id")["members"],
        json!([{"value":TWO}])
    );
    Ok(())
}

fn service(pool: PgPool) -> Arc<PgService> {
    let config = PgServiceConfig {
        encryption_secret: PEPPER.to_owned(),
        ..PgServiceConfig::without_key()
    };
    Arc::new(PgService::new(
        Arc::new(SqlxPgExecutor::new(pool, None)),
        config,
    ))
}

fn app(
    env: &ou_config::EnvSource,
    service: Arc<PgService>,
) -> Result<Router, Box<dyn std::error::Error + Send + Sync>> {
    let edition = crate::edition::decide(env, None)?;
    Ok(router(env, &edition, "https://scim.example.com", service)?)
}

async fn response_body(
    response: Response,
) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let bytes = to_bytes(response.into_body(), 65536).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[tokio::test]
async fn router_requires_bearer_and_issues_a_compatible_token_from_basic_credentials() -> TestResult
{
    let env = ou_config::EnvSource::from_pairs([(ENV_KEY, config_value().to_string())]);
    let pool =
        sqlx::postgres::PgPoolOptions::new().connect_lazy("postgres://unused@127.0.0.1/unused")?;
    let app = app(&env, service(pool))?;
    let unauthenticated = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{BASE}/workspace/Users"))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(unauthenticated.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(unauthenticated.headers()[header::CONTENT_TYPE], MIME);
    assert_eq!(
        unauthenticated.headers()[header::WWW_AUTHENTICATE],
        "Bearer"
    );
    assert_eq!(unauthenticated.headers()[header::CACHE_CONTROL], "no-store");

    let basic = general_purpose::STANDARD.encode(format!("directory:{CLIENT}"));
    let reply = app
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri(format!("{BASE}/workspace/oauth/token"))
                .header(header::AUTHORIZATION, format!("Basic {basic}"))
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .body(Body::from("grant_type=client_credentials"))?,
        )
        .await?;
    assert_eq!(reply.status(), StatusCode::OK);
    assert_eq!(reply.headers()[header::PRAGMA], "no-cache");
    let reply = response_body(reply).await?;
    let token = reply["access_token"]
        .as_str()
        .ok_or("missing access token")?;
    let policy = parse_config(Some(&config_value().to_string()))?;
    assert!(policy
        .get("workspace")
        .ok_or("missing connection")?
        .accepts_bearer(
            Some(&format!("Bearer {token}")),
            "workspace",
            PEPPER,
            Utc::now().timestamp_millis(),
        ));
    Ok(())
}

async fn project(pool: &PgPool) -> Result<uuid::Uuid, sqlx::Error> {
    let id = uuid::Uuid::new_v4();
    sqlx::query(
        r#"INSERT INTO "Project" ("_id", "version", "name", "slug") VALUES ($1, 1, $2, $2)"#,
    )
    .bind(id)
    .bind(id.to_string())
    .execute(pool)
    .await?;
    Ok(id)
}

async fn team(
    pool: &PgPool,
    project: uuid::Uuid,
    required: bool,
) -> Result<uuid::Uuid, sqlx::Error> {
    let id = uuid::Uuid::new_v4();
    sqlx::query(
        r#"INSERT INTO "Team" ("_id", "version", "projectId", "name", "slug", "shouldHaveAtLeastOneMember")
           VALUES ($1, 1, $2, $3, $3, $4)"#,
    ).bind(id).bind(project).bind(id.to_string()).bind(required).execute(pool).await?;
    Ok(id)
}

#[tokio::test]
async fn stored_resources_and_grants_stay_scoped_and_failed_writes_roll_back() -> TestResult {
    let Some((_db, pool)) = ou_db_pg::testing::fresh_pool().await? else {
        return Ok(());
    };
    let project_a = project(&pool).await?;
    let project_b = project(&pool).await?;
    let owners = team(&pool, project_a, true).await?;
    let staff = team(&pool, project_a, false).await?;
    let other_team = team(&pool, project_b, false).await?;
    let a = Target::Project {
        project_id: project_a,
        members_team_id: owners,
        groups: BTreeMap::from([
            ("Staff".to_owned(), staff),
            ("Wrong tenant".to_owned(), other_team),
        ]),
    };
    let b = Target::Project {
        project_id: project_b,
        members_team_id: other_team,
        groups: BTreeMap::new(),
    };
    let service = service(pool.clone());
    let a = Directory::new(&service, &a, "left");
    let b = Directory::new(&service, &b, "right");

    let user = a
        .mutate(
            Kind::User,
            Mutation::Create,
            json!({
                "userName":"alice@example.com", "externalId":"alice-directory-id"
            }),
        )
        .await?
        .ok_or("missing user")?;
    let account = user.subject_id.ok_or("missing account")?;
    let duplicate = a
        .mutate(
            Kind::User,
            Mutation::Create,
            json!({
                "userName":"duplicate@example.com", "externalId":"alice-directory-id"
            }),
        )
        .await;
    assert!(matches!(
        duplicate,
        Err(Problem {
            status: StatusCode::CONFLICT,
            ..
        })
    ));
    let has_account: bool = sqlx::query_scalar(
        r#"SELECT EXISTS (SELECT 1 FROM "User" WHERE email = 'duplicate@example.com')"#,
    )
    .fetch_one(&pool)
    .await?;
    assert!(!has_account);
    let (page, total) = a.list(Kind::User, 1, 0, None).await?;
    assert!(page.is_empty());
    assert_eq!(total, 1);
    let foreign = b.read(Kind::User, user.id).await;
    assert!(matches!(
        foreign,
        Err(Problem {
            status: StatusCode::NOT_FOUND,
            ..
        })
    ));
    let foreign_team = a
        .mutate(
            Kind::Group,
            Mutation::Create,
            json!({"displayName":"Wrong tenant"}),
        )
        .await;
    assert!(matches!(
        foreign_team,
        Err(Problem {
            status: StatusCode::CONFLICT,
            ..
        })
    ));

    let foreign_user = b
        .mutate(
            Kind::User,
            Mutation::Create,
            json!({"userName":"bob@example.com"}),
        )
        .await?
        .ok_or("missing foreign user")?;
    let cross_scope_group = a
        .mutate(
            Kind::Group,
            Mutation::Create,
            json!({
                "displayName":"Staff","members":[{"value":foreign_user.id}],
            }),
        )
        .await;
    assert!(matches!(
        cross_scope_group,
        Err(Problem {
            status: StatusCode::BAD_REQUEST,
            ..
        })
    ));

    let manual = uuid::Uuid::new_v4();
    sqlx::query(
        r#"INSERT INTO "TeamMember" ("_id", "version", "projectId", "teamId", "userId", "hasAcceptedInvitation")
           VALUES ($1, 1, $2, $3, $4, true)"#,
    ).bind(manual).bind(project_a).bind(staff).bind(account).execute(&pool).await?;
    let group = a
        .mutate(
            Kind::Group,
            Mutation::Create,
            json!({
                "displayName":"Staff", "members":[{"value":user.id}],
            }),
        )
        .await?
        .ok_or("missing group")?;
    a.mutate(Kind::Group, Mutation::Delete(group.id), Value::Null)
        .await?;
    let manual_survived: bool =
        sqlx::query_scalar(r#"SELECT "deletedAt" IS NULL FROM "TeamMember" WHERE "_id" = $1"#)
            .bind(manual)
            .fetch_one(&pool)
            .await?;
    assert!(manual_survived);

    let deactivation = a
        .mutate(
            Kind::User,
            Mutation::Patch(user.id),
            json!({
                "Operations": [{"op":"replace","path":"active","value":false}]
            }),
        )
        .await;
    assert!(matches!(
        deactivation,
        Err(Problem {
            status: StatusCode::CONFLICT,
            ..
        })
    ));
    let again = a.read(Kind::User, user.id).await?;
    assert_eq!(
        again.data.attributes.get("active"),
        Some(&Value::Bool(true))
    );
    let owner_count: i64 = sqlx::query_scalar(
        r#"SELECT count(*) FROM "TeamMember" WHERE "teamId" = $1 AND "deletedAt" IS NULL"#,
    )
    .bind(owners)
    .fetch_one(&pool)
    .await?;
    assert_eq!(owner_count, 1);
    Ok(())
}

#[tokio::test]
async fn status_page_deprovisioning_revokes_only_the_owned_reader_and_session() -> TestResult {
    let Some((_db, pool)) = ou_db_pg::testing::fresh_pool().await? else {
        return Ok(());
    };
    let project = project(&pool).await?;
    let page = uuid::Uuid::new_v4();
    let other_page = uuid::Uuid::new_v4();
    for page in [page, other_page] {
        sqlx::query(
            r#"INSERT INTO "StatusPage" ("_id", "version", "projectId", "name", "slug", "isPublicStatusPage")
               VALUES ($1, 1, $2, $3, $3, false)"#,
        ).bind(page).bind(project).bind(page.to_string()).execute(&pool).await?;
    }
    let service = service(pool.clone());
    let target = Target::StatusPage(page);
    let other_target = Target::StatusPage(other_page);
    let directory = Directory::new(&service, &target, "page");
    let other = Directory::new(&service, &other_target, "other");
    let input = json!({"userName":"reader@example.com"});
    let owned = directory
        .mutate(Kind::User, Mutation::Create, input.clone())
        .await?
        .ok_or("missing reader")?;
    let other = other
        .mutate(Kind::User, Mutation::Create, input)
        .await?
        .ok_or("missing other reader")?;
    let owned_reader = owned.subject_id.ok_or("missing reader subject")?;
    let other_reader = other.subject_id.ok_or("missing other subject")?;
    for (page, reader) in [(page, owned_reader), (other_page, other_reader)] {
        sqlx::query(
            r#"INSERT INTO "StatusPagePrivateUserSession"
               ("version", "projectId", "statusPageId", "statusPagePrivateUserId", "refreshToken", "refreshTokenExpiresAt")
               VALUES (1, $1, $2, $3, $4, now() + interval '1 day')"#,
        ).bind(project).bind(page).bind(reader).bind(reader.to_string()).execute(&pool).await?;
    }
    directory
        .mutate(Kind::User, Mutation::Delete(owned.id), Value::Null)
        .await?;
    for (reader, revoked) in [(owned_reader, true), (other_reader, false)] {
        let actual: bool = sqlx::query_scalar(
            r#"SELECT "isRevoked" FROM "StatusPagePrivateUserSession" WHERE "statusPagePrivateUserId" = $1"#,
        ).bind(reader).fetch_one(&pool).await?;
        assert_eq!(actual, revoked);
        let deleted: bool = sqlx::query_scalar(
            r#"SELECT "deletedAt" IS NOT NULL FROM "StatusPagePrivateUser" WHERE "_id" = $1"#,
        )
        .bind(reader)
        .fetch_one(&pool)
        .await?;
        assert_eq!(deleted, revoked);
    }
    Ok(())
}
