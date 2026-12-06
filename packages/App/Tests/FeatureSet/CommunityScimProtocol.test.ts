import { describe, expect, test } from "@jest/globals";
import { JSONObject } from "Common/Types/JSON";
import { CommunityScimResource } from "Common/Server/Infrastructure/Postgres/CommunityScimResource";
import {
  applyPatch,
  listResponse,
  projectResource,
  readGroup,
  readUser,
  UserResourceData,
} from "../../API/CommunityScim/Protocol";
import {
  acceptsBearer,
  acceptsClientSecret,
  Connection,
  issueScimAccessToken,
  SCIM_TOKEN_LIFETIME_SECONDS,
} from "../../API/CommunityScim/Config";
import { createHash } from "node:crypto";

const first: string = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdee";
const second: string = "018f7abd-d2d8-7f4e-9dc1-e08b90f1cdef";
const date: Date = new Date("2026-01-02T03:04:05.000Z");

function resource(kind: "User" | "Group"): CommunityScimResource {
  return {
    connection: "workspace:project",
    id: first,
    kind,
    name: "test",
    externalId: "external",
    subjectId: second,
    attributes:
      kind === "User"
        ? {
            userName: "person@example.com",
            active: true,
            emails: [{ value: "person@example.com" }],
            name: {},
          }
        : { displayName: "Test", members: [first] },
    createdAt: date,
    updatedAt: date,
  };
}

describe("Community SCIM", () => {
  test("accepts only the scoped bearer token", () => {
    const credential: string = "b".repeat(36);
    const connection: Connection = {
      kind: "status-page",
      statusPageId: first,
      tokenSha256: createHash("sha256").update(credential).digest("hex"),
    };
    expect(acceptsBearer("Bearer " + credential, connection)).toBe(true);
    expect(acceptsBearer("Bearer " + "c".repeat(36), connection)).toBe(false);
    expect(acceptsBearer(undefined, connection)).toBe(false);
  });

  test("deactivates an identity with a patch and drops unrelated attributes", () => {
    const result: UserResourceData = readUser(
      applyPatch(resource("User"), {
        Operations: [
          { op: "replace", value: { active: false, isMasterAdmin: true } },
        ],
      }),
    );
    expect(result.attributes["active"]).toBe(false);
    expect(result.attributes).not.toHaveProperty("isMasterAdmin");
  });

  test("binds OAuth access tokens to the connection, credential and expiry", () => {
    const secret: string = "s".repeat(36);
    const connection: Connection = {
      kind: "status-page",
      statusPageId: first,
      tokenSha256: "a".repeat(64),
      oauthClient: {
        id: "directory",
        secretSha256: createHash("sha256").update(secret).digest("hex"),
      },
    };
    expect(acceptsClientSecret(connection, "directory", secret)).toBe(true);
    expect(acceptsClientSecret(connection, "other", secret)).toBe(false);
    expect(acceptsClientSecret(connection, "directory", "x".repeat(36))).toBe(
      false,
    );

    const token: string = issueScimAccessToken(connection, "workspace");
    const stale: string = issueScimAccessToken(
      connection,
      "workspace",
      Date.now() - (SCIM_TOKEN_LIFETIME_SECONDS + 1) * 1000,
    );
    expect(acceptsBearer("Bearer " + token, connection, "workspace")).toBe(
      true,
    );
    expect(acceptsBearer("Bearer " + token, connection, "other")).toBe(false);
    expect(acceptsBearer("Bearer " + stale, connection, "workspace")).toBe(
      false,
    );
    expect(
      acceptsBearer(
        "Bearer " + token,
        { ...connection, tokenSha256: "b".repeat(64) },
        "workspace",
      ),
    ).toBe(false);
  });

  test("applies group deltas once and renders only the SCIM identifiers", () => {
    const original: CommunityScimResource = resource("Group");
    const result: UserResourceData = readGroup(
      applyPatch(original, {
        Operations: [
          {
            op: "add",
            path: "members",
            value: [{ value: second }, { value: second }],
          },
          { op: "remove", path: `members[value eq "${first}"]` },
        ],
      }),
    );
    expect(result.attributes["members"]).toEqual([second]);
    const exposed: JSONObject = projectResource(
      { ...original, ...result },
      "/Groups/" + first,
    );
    expect(exposed["members"]).toEqual([{ value: second }]);
    expect(exposed).not.toHaveProperty("subjectId");
  });

  test("preserves the full result count for a zero-size page", () => {
    expect(listResponse([], 14, 1)).toMatchObject({
      Resources: [],
      itemsPerPage: 0,
      totalResults: 14,
    });
  });
});
