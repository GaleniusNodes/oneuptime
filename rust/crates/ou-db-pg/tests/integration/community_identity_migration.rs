use ou_db_pg::{run_release_migrations, testing::fresh_baseline_pool};
use ou_testkit::TestPgDatabase;
use serde_json::Value;
use sqlx::PgPool;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const MIGRATION: &str = "KeepCommunityIdentityTables";
const MCP_MIGRATION: &str = "AddExternalMcpServerToolCallTimeout1809189530000";
const TELEMETRY_MIGRATION: &str = "AddTelemetryInsightSwitches1809189540000";

// Galenius production's TypeORM migrations create these tables and indexes.
const GALENIUS_SCHEMA: &str = r#"
    CREATE TABLE public."CommunityScimResource" (
        "connection" character varying(100) NOT NULL, "id" uuid NOT NULL,
        "kind" character varying(8) NOT NULL, "name" character varying(320) NOT NULL,
        "externalId" character varying(255), "attributes" jsonb NOT NULL, "subjectId" uuid,
        "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
        "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
        CONSTRAINT "PK_d45cd6757778c55536f39052cb4" PRIMARY KEY ("connection", "id")
    );
    CREATE UNIQUE INDEX "IDX_CommunityScimResource_scope_name"
        ON public."CommunityScimResource" ("connection", "kind", "name");
    CREATE UNIQUE INDEX "IDX_CommunityScimResource_scope_external"
        ON public."CommunityScimResource" ("connection", "kind", "externalId");
    CREATE TABLE public."CommunityRoleGrant" (
        "projectId" uuid NOT NULL, "key" character varying(64) NOT NULL,
        "kind" character varying(6) NOT NULL, "targetId" uuid NOT NULL, "rowId" uuid NOT NULL,
        CONSTRAINT "UQ_f8c62110d031d8c847f4d704425" UNIQUE ("rowId"),
        CONSTRAINT "PK_1608b42306d51f6ab2c3847fda3" PRIMARY KEY ("projectId", "key")
    );
"#;

const COMMUNITY_ROWS: &str = r#"
    INSERT INTO public."CommunityScimResource"
        ("connection", "id", "kind", "name", "externalId", "attributes", "subjectId")
        VALUES ('directory', '00000000-0000-4000-8000-000000000001', 'User', 'dev@example.com',
                'external-user', '{"active": true}', '00000000-0000-4000-8000-000000000002');
    INSERT INTO public."CommunityRoleGrant" ("projectId", "key", "kind", "targetId", "rowId")
        VALUES ('00000000-0000-4000-8000-000000000003', 'operator', 'apiKey',
                '00000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000005');
"#;

async fn community_rows_and_table_oids(pool: &PgPool) -> Result<(Value, Value), sqlx::Error> {
    sqlx::query_as(
        r#"SELECT
            (SELECT jsonb_build_array(resource.tableoid, to_jsonb(resource))
             FROM public."CommunityScimResource" resource),
            (SELECT jsonb_build_array(grant_row.tableoid, to_jsonb(grant_row))
             FROM public."CommunityRoleGrant" grant_row)"#,
    )
    .fetch_one(pool)
    .await
}

#[tokio::test]
async fn a_fresh_release_supports_galenius_identity_records() -> TestResult {
    let db = ou_testkit::or_skip!(TestPgDatabase::create_empty().await?);
    let pool = db.connect().await?;
    let applied = run_release_migrations(&pool).await?;
    assert!(applied.iter().any(|name| name == MIGRATION));

    sqlx::raw_sql(COMMUNITY_ROWS).execute(&pool).await?;
    let (resource, grant) = community_rows_and_table_oids(&pool).await?;
    assert!(resource[1]["createdAt"].is_string());
    assert!(resource[1]["updatedAt"].is_string());
    assert_eq!(resource[1]["attributes"]["active"], true);
    assert_eq!(grant[1]["kind"], "apiKey");

    let indexes: Vec<String> = sqlx::query_scalar(
        r#"SELECT index_class.relname::text
           FROM pg_catalog.pg_index AS idx
           JOIN pg_catalog.pg_class AS index_class ON index_class.oid = idx.indexrelid
           WHERE idx.indrelid IN ('public."CommunityScimResource"'::regclass,
                                  'public."CommunityRoleGrant"'::regclass)
             AND idx.indisunique AND idx.indisvalid
           ORDER BY index_class.relname COLLATE "C""#,
    )
    .fetch_all(&pool)
    .await?;
    assert_eq!(
        indexes,
        [
            "IDX_CommunityScimResource_scope_external",
            "IDX_CommunityScimResource_scope_name",
            "PK_1608b42306d51f6ab2c3847fda3",
            "PK_d45cd6757778c55536f39052cb4",
            "UQ_f8c62110d031d8c847f4d704425",
        ]
    );
    Ok(())
}

#[tokio::test]
async fn galenius_rows_survive_the_colliding_typeorm_migrations_and_a_retry() -> TestResult {
    let (_db, pool) = ou_testkit::or_skip!(fresh_baseline_pool().await?);
    // At these two timestamps Galenius shipped different TypeORM migrations.
    sqlx::raw_sql(
        r#"ALTER TABLE public."ExternalMcpServer" DROP COLUMN "toolCallTimeoutInSeconds";
           ALTER TABLE public."Project" DROP COLUMN "enableProfileInsights",
             DROP COLUMN "enableTraceInsights", DROP COLUMN "enableExceptionInsights",
             DROP COLUMN "enableMetricInsights", DROP COLUMN "enableLogInsights";
           DELETE FROM public.migrations WHERE name IN (
             'AddExternalMcpServerToolCallTimeout1809189530000',
             'AddTelemetryInsightSwitches1809189540000');
           INSERT INTO public.migrations ("timestamp", name) VALUES
             (1809189530000, 'AddCommunityScimResource1809189530000'),
             (1809189540000, 'AddCommunityRoleGrants1809189540000');"#,
    )
    .execute(&pool)
    .await?;
    sqlx::raw_sql(GALENIUS_SCHEMA).execute(&pool).await?;
    sqlx::raw_sql(COMMUNITY_ROWS).execute(&pool).await?;
    let before = community_rows_and_table_oids(&pool).await?;

    let applied = run_release_migrations(&pool).await?;
    assert!(applied.starts_with(&[MCP_MIGRATION.to_string(), TELEMETRY_MIGRATION.to_string()]));
    assert!(applied.iter().any(|name| name == MIGRATION));
    assert_eq!(community_rows_and_table_oids(&pool).await?, before);

    let history: Vec<(i64, String)> = sqlx::query_as(
        r#"SELECT "timestamp", name::text FROM public.migrations
           WHERE "timestamp" IN (1809189530000, 1809189540000)
           ORDER BY "timestamp", name COLLATE "C""#,
    )
    .fetch_all(&pool)
    .await?;
    assert_eq!(
        history,
        [
            (
                1_809_189_530_000,
                "AddCommunityScimResource1809189530000".to_string()
            ),
            (1_809_189_530_000, MCP_MIGRATION.to_string()),
            (
                1_809_189_540_000,
                "AddCommunityRoleGrants1809189540000".to_string()
            ),
            (1_809_189_540_000, TELEMETRY_MIGRATION.to_string()),
        ]
    );

    sqlx::query("DELETE FROM public.ou_schema_migrations WHERE name = $1")
        .bind(MIGRATION)
        .execute(&pool)
        .await?;
    assert_eq!(run_release_migrations(&pool).await?, [MIGRATION]);
    assert_eq!(community_rows_and_table_oids(&pool).await?, before);
    assert!(run_release_migrations(&pool).await?.is_empty());
    Ok(())
}
