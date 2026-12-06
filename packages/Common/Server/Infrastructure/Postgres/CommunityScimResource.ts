import { JSONObject } from "../../../Types/JSON";
import { DataSource, EntitySchema, Repository } from "typeorm";

export type CommunityScimResourceKind = "User" | "Group" | "Grant";

export interface CommunityScimResource {
  connection: string;
  id: string;
  kind: CommunityScimResourceKind;
  name: string;
  externalId: string | null;
  attributes: JSONObject;
  subjectId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

const schema: EntitySchema<CommunityScimResource> =
  new EntitySchema<CommunityScimResource>({
    name: "CommunityScimResource",
    tableName: "CommunityScimResource",
    columns: {
      connection: { type: "varchar", length: 100, primary: true },
      id: { type: "uuid", primary: true },
      kind: { type: "varchar", length: 8 },
      name: { type: "varchar", length: 320 },
      externalId: { type: "varchar", length: 255, nullable: true },
      attributes: { type: "jsonb" },
      subjectId: { type: "uuid", nullable: true },
      createdAt: { type: "timestamptz", createDate: true },
      updatedAt: { type: "timestamptz", updateDate: true },
    },
    indices: [
      {
        name: "IDX_CommunityScimResource_scope_name",
        columns: ["connection", "kind", "name"],
        unique: true,
      },
      {
        name: "IDX_CommunityScimResource_scope_external",
        columns: ["connection", "kind", "externalId"],
        unique: true,
      },
    ],
  });

export function getCommunityScimRepository(
  database: DataSource,
): Repository<CommunityScimResource> {
  return database.getRepository(schema);
}

export default schema;
