import { MigrationInterface, QueryRunner } from "typeorm";

export class AddCommunityRoleGrants1809189540000 implements MigrationInterface {
  public name: string = "AddCommunityRoleGrants1809189540000";

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "CommunityRoleGrant" ("projectId" uuid NOT NULL, "key" character varying(64) NOT NULL, "kind" character varying(6) NOT NULL, "targetId" uuid NOT NULL, "rowId" uuid NOT NULL, CONSTRAINT "UQ_f8c62110d031d8c847f4d704425" UNIQUE ("rowId"), CONSTRAINT "PK_1608b42306d51f6ab2c3847fda3" PRIMARY KEY ("projectId", "key"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "CommunityRoleGrant"`);
  }
}
