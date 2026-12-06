import { CommunityScimResource } from "Common/Server/Infrastructure/Postgres/CommunityScimResource";
import Email from "Common/Types/Email";
import { JSONArray, JSONObject } from "Common/Types/JSON";
import ObjectID from "Common/Types/ObjectID";

export const SCIM_CORE: string = "urn:ietf:params:scim:schemas:core:2.0:";
export const SCIM_MESSAGES: string = "urn:ietf:params:scim:api:messages:2.0:";
export const MAX_GROUP_MEMBERS: number = 500;

export class ScimProblem extends Error {
  public constructor(
    public readonly status: number,
    message: string,
    public readonly scimType?: string,
  ) {
    super(message);
  }
}

export function asObject(input: unknown): JSONObject {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ScimProblem(400, "Send a JSON resource object.", "invalidSyntax");
  }

  return input as JSONObject;
}

export function requiredText(
  value: unknown,
  max: number,
  attribute: string,
): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new ScimProblem(
      400,
      `${attribute} must be a nonempty string of up to ${max} characters.`,
      "invalidValue",
    );
  }

  return value.trim();
}

function externalId(value: unknown): string | null {
  return value === undefined || value === null
    ? null
    : requiredText(value, 255, "externalId");
}

function readEmail(data: JSONObject): string {
  const values: Array<JSONObject> = Array.isArray(data["emails"])
    ? data["emails"].map(asObject)
    : [];
  const selected: JSONObject | undefined =
    values.find((entry: JSONObject): boolean => {
      return entry["primary"] === true;
    }) ||
    values.find((entry: JSONObject): boolean => {
      return entry["type"] === "work";
    }) ||
    values[0];
  const input: string = requiredText(
    selected?.["value"] || data["userName"],
    320,
    "email",
  );

  try {
    return new Email(input.toLowerCase()).toString();
  } catch {
    throw new ScimProblem(
      400,
      "Provide a valid email address.",
      "invalidValue",
    );
  }
}

export interface UserResourceData {
  name: string;
  externalId: string | null;
  attributes: JSONObject;
}

export function readUser(input: unknown): UserResourceData {
  const data: JSONObject = asObject(input);
  const userName: string = requiredText(data["userName"], 320, "userName");
  const email: string = readEmail(data);
  const active: unknown = data["active"] ?? true;
  if (typeof active !== "boolean") {
    throw new ScimProblem(400, "active must be true or false.", "invalidValue");
  }

  const name: JSONObject = data["name"] ? asObject(data["name"]) : {};
  const nameAttributes: JSONObject = {};
  for (const key of ["givenName", "familyName", "formatted"]) {
    if (name[key] !== undefined && name[key] !== "") {
      nameAttributes[key] = requiredText(name[key], 255, key);
    }
  }

  const attributes: JSONObject = {
    userName,
    active,
    emails: [{ value: email, type: "work", primary: true }],
    name: nameAttributes,
  };

  if (data["displayName"]) {
    attributes["displayName"] = requiredText(
      data["displayName"],
      255,
      "displayName",
    );
  }

  return {
    name: userName.toLowerCase(),
    externalId: externalId(data["externalId"]),
    attributes,
  };
}

export function emailOf(data: CommunityScimResource): string {
  return readEmail(data.attributes);
}

export function readMembers(value: unknown): Array<string> {
  if (!Array.isArray(value) || value.length > MAX_GROUP_MEMBERS) {
    throw new ScimProblem(
      400,
      `Provide up to ${MAX_GROUP_MEMBERS} group members.`,
      "invalidValue",
    );
  }

  const members: Set<string> = new Set();
  for (const raw of value) {
    const member: unknown = asObject(raw)["value"];
    if (typeof member !== "string" || !ObjectID.isValidUUID(member)) {
      throw new ScimProblem(
        400,
        "Each group member must identify a provisioned user.",
        "invalidValue",
      );
    }
    members.add(member.toLowerCase());
  }

  return [...members];
}

export function readGroup(input: unknown): UserResourceData {
  const value: JSONObject = asObject(input);
  const displayName: string = requiredText(
    value["displayName"],
    255,
    "displayName",
  );
  const members: Array<string> = readMembers(value["members"] ?? []);
  return {
    name: displayName.toLowerCase(),
    externalId: externalId(value["externalId"]),
    attributes: { displayName, members },
  };
}

export function projectResource(
  resource: CommunityScimResource,
  location: string,
): JSONObject {
  const attributes: JSONObject = { ...resource.attributes };
  if (resource.kind === "Group") {
    attributes["members"] = (
      resource.attributes["members"] as Array<string>
    ).map((value: string): JSONObject => {
      return { value };
    });
  }
  if (resource.externalId) {
    attributes["externalId"] = resource.externalId;
  }
  return {
    ...attributes,
    schemas: [SCIM_CORE + resource.kind],
    id: resource.id,
    meta: {
      resourceType: resource.kind,
      location,
      created: resource.createdAt.toISOString(),
      lastModified: resource.updatedAt.toISOString(),
    },
  };
}

function patchData(resource: CommunityScimResource): JSONObject {
  return projectResource(resource, "");
}

export function applyPatch(
  resource: CommunityScimResource,
  body: unknown,
): JSONObject {
  const envelope: JSONObject = asObject(body);
  const operations: unknown = envelope["Operations"];
  if (
    !Array.isArray(operations) ||
    operations.length === 0 ||
    operations.length > 50
  ) {
    throw new ScimProblem(
      400,
      "Provide between 1 and 50 patch operations.",
      "invalidSyntax",
    );
  }

  const result: JSONObject = patchData(resource);
  const allowed: Map<string, string> = new Map(
    (resource.kind === "User"
      ? ["userName", "active", "emails", "displayName", "name", "externalId"]
      : ["displayName", "members", "externalId"]
    ).map((name: string): [string, string] => {
      return [name.toLowerCase(), name];
    }),
  );

  for (const raw of operations) {
    const operation: JSONObject = asObject(raw);
    const verb: string = String(operation["op"] || "").toLowerCase();
    const path: unknown = operation["path"];
    const value: unknown = operation["value"];
    if (!["add", "remove", "replace"].includes(verb)) {
      throw new ScimProblem(
        400,
        "Use add, remove or replace for a patch operation.",
        "invalidSyntax",
      );
    }

    if (!path && verb !== "remove") {
      for (const [key, property] of Object.entries(asObject(value))) {
        const canonical: string | undefined = allowed.get(key.toLowerCase());
        if (canonical) {
          result[canonical] = property;
        }
      }
      continue;
    }

    if (typeof path !== "string") {
      throw new ScimProblem(
        400,
        "Provide a patch attribute path.",
        "invalidPath",
      );
    }

    const memberPattern: RegExp = /^members\[value\s+eq\s+"([0-9a-f-]+)"\]$/i;
    const memberPath: RegExpExecArray | null = memberPattern.exec(path);
    if (
      resource.kind === "Group" &&
      (path.toLowerCase() === "members" || memberPath)
    ) {
      const current: Array<string> = readMembers(result["members"] ?? []);
      const targets: Array<string> = memberPath
        ? [memberPath[1]!.toLowerCase()]
        : readMembers(value ?? []);
      const updated: Array<string> =
        verb === "remove"
          ? targets.length
            ? current.filter((entry: string): boolean => {
                return !targets.includes(entry);
              })
            : []
          : verb === "add"
            ? Array.from(new Set([...current, ...targets]))
            : targets;

      result["members"] = updated.map((entry: string): JSONObject => {
        return { value: entry };
      });
      continue;
    }

    const canonical: string | undefined = allowed.get(path.toLowerCase());
    const namePattern: RegExp = /^name\.(givenName|familyName|formatted)$/i;
    const namePath: RegExpExecArray | null = namePattern.exec(path);
    if (resource.kind === "User" && namePath) {
      const field: string = (
        {
          givenname: "givenName",
          familyname: "familyName",
          formatted: "formatted",
        } as Record<string, string>
      )[namePath[1]!.toLowerCase()]!;
      const name: JSONObject = asObject(result["name"]);
      if (verb === "remove") {
        delete name[field];
      } else {
        name[field] = requiredText(value, 255, path);
      }
      continue;
    }

    if (!canonical) {
      throw new ScimProblem(
        400,
        "This attribute path is not supported.",
        "invalidPath",
      );
    }
    if (verb === "remove") {
      delete result[canonical];
    } else {
      result[canonical] = value as JSONObject[string];
    }
  }

  return result;
}

export function listResponse(
  rows: JSONArray,
  total: number,
  startIndex: number,
): JSONObject {
  return {
    schemas: [SCIM_MESSAGES + "ListResponse"],
    totalResults: total,
    startIndex,
    itemsPerPage: rows.length,
    Resources: rows,
  };
}
