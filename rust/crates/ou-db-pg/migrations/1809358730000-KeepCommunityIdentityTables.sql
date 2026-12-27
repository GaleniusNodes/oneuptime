-- The Galenius TypeORM migration created the SCIM table and both indexes
-- in one transaction. Build the indexes here only on a newly created table.
DO $$
BEGIN
    IF to_regclass('public."CommunityScimResource"') IS NULL THEN
        CREATE TABLE public."CommunityScimResource" (
            "connection" character varying(100) NOT NULL,
            "id" uuid NOT NULL,
            "kind" character varying(8) NOT NULL,
            "name" character varying(320) NOT NULL,
            "externalId" character varying(255),
            "attributes" jsonb NOT NULL,
            "subjectId" uuid,
            "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
            "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
            CONSTRAINT "PK_d45cd6757778c55536f39052cb4" PRIMARY KEY ("connection", "id")
        );
        CREATE UNIQUE INDEX "IDX_CommunityScimResource_scope_name"
            ON public."CommunityScimResource" ("connection", "kind", "name");
        CREATE UNIQUE INDEX "IDX_CommunityScimResource_scope_external"
            ON public."CommunityScimResource" ("connection", "kind", "externalId");
    END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public."CommunityRoleGrant" (
    "projectId" uuid NOT NULL,
    "key" character varying(64) NOT NULL,
    "kind" character varying(6) NOT NULL,
    "targetId" uuid NOT NULL,
    "rowId" uuid NOT NULL,
    CONSTRAINT "UQ_f8c62110d031d8c847f4d704425" UNIQUE ("rowId"),
    CONSTRAINT "PK_1608b42306d51f6ab2c3847fda3" PRIMARY KEY ("projectId", "key")
);
