import { DataSource, EntitySchema, Repository } from "typeorm";

export interface CommunityRoleGrant {
  projectId: string;
  key: string;
  kind: "team" | "apiKey";
  targetId: string;
  rowId: string;
}

const schema: EntitySchema<CommunityRoleGrant> =
  new EntitySchema<CommunityRoleGrant>({
    name: "CommunityRoleGrant",
    tableName: "CommunityRoleGrant",
    columns: {
      projectId: { type: "uuid", primary: true },
      key: { type: "varchar", length: 64, primary: true },
      kind: { type: "varchar", length: 6 },
      targetId: { type: "uuid" },
      rowId: { type: "uuid", unique: true },
    },
  });

export function getCommunityRoleGrants(
  database: DataSource,
): Repository<CommunityRoleGrant> {
  return database.getRepository(schema);
}

export default schema;
