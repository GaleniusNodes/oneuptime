import { MigrationInterface, QueryRunner } from "typeorm";

export class AddCommunityScimResource1809189530000
  implements MigrationInterface
{
  public name: string = "AddCommunityScimResource1809189530000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "CommunityScimResource" ("connection" character varying(100) NOT NULL, "id" uuid NOT NULL, "kind" character varying(8) NOT NULL, "name" character varying(320) NOT NULL, "externalId" character varying(255), "attributes" jsonb NOT NULL, "subjectId" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d45cd6757778c55536f39052cb4" PRIMARY KEY ("connection", "id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_CommunityScimResource_scope_name" ON "CommunityScimResource" ("connection", "kind", "name")`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_CommunityScimResource_scope_external" ON "CommunityScimResource" ("connection", "kind", "externalId")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_CommunityScimResource_scope_external"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_CommunityScimResource_scope_name"`,
    );
    await queryRunner.query(`DROP TABLE "CommunityScimResource"`);
  }
}
