import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import EnterpriseEdition from "Common/Server/Enterprise/EnterpriseEdition";
import {
  EncryptionSecret,
  IsBillingEnabled,
  IsEnterpriseEditionRequested,
  OneUptimeEdition,
} from "Common/Server/EnvironmentConfig";
import ObjectID from "Common/Types/ObjectID";
import { z } from "zod";

interface ProjectTarget {
  kind: "project";
  projectId: string;
  membersTeamId: string;
  groups?: Record<string, string>;
}

interface PageTarget {
  kind: "status-page";
  statusPageId: string;
}

export type Connection = {
  tokenSha256: string;
  oauthClient?: { id: string; secretSha256: string };
} & (ProjectTarget | PageTarget);

const ENV_KEY: string = "ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS";
const id: z.ZodString = z.string().refine((value: string): boolean => {
  return ObjectID.isValidUUID(value) && value === value.toLowerCase();
});
const token: z.ZodString = z.string().regex(/^[0-9a-f]{64}$/);
const oauthClient: z.ZodObject = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,63}$/),
  secretSha256: token,
});
const policy: z.ZodType<unknown> = z.record(
  z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("project"),
      projectId: id,
      membersTeamId: id,
      groups: z.record(z.string().trim().min(1).max(255), id).optional(),
      tokenSha256: token,
      oauthClient: oauthClient.optional(),
    }),
    z.strictObject({
      kind: z.literal("status-page"),
      statusPageId: id,
      tokenSha256: token,
      oauthClient: oauthClient.optional(),
    }),
  ]),
);

function readConfig(): ReadonlyMap<string, Connection> {
  const raw: string | undefined = process.env[ENV_KEY];
  if (
    IsBillingEnabled ||
    IsEnterpriseEditionRequested ||
    OneUptimeEdition === "enterprise" ||
    !raw?.trim()
  ) {
    return new Map();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${ENV_KEY} must contain a JSON object.`);
  }

  const result: z.ZodSafeParseResult<unknown> = policy.safeParse(parsed);
  if (!result.success) {
    throw new Error(`${ENV_KEY} contains an invalid connection.`);
  }

  const connections: ReadonlyMap<string, Connection> = new Map(
    Object.entries(result.data as Record<string, Connection>),
  );
  const tokens: Set<string> = new Set();
  const targets: Set<string> = new Set();

  for (const connection of connections.values()) {
    const target: string =
      connection.kind === "project"
        ? `project:${connection.projectId}`
        : `status-page:${connection.statusPageId}`;
    const credentials: Array<string> = [connection.tokenSha256];
    if (connection.oauthClient) {
      credentials.push(connection.oauthClient.secretSha256);
    }
    if (
      targets.has(target) ||
      new Set(credentials).size !== credentials.length ||
      credentials.some((credential: string): boolean => {
        return tokens.has(credential);
      })
    ) {
      throw new Error(`${ENV_KEY} requires distinct targets and credentials.`);
    }

    for (const credential of credentials) {
      tokens.add(credential);
    }
    targets.add(target);

    if (connection.kind === "project") {
      const teams: Array<string> = [
        connection.membersTeamId,
        ...Object.values(connection.groups || {}),
      ];
      if (new Set(teams).size !== teams.length) {
        throw new Error(
          `${ENV_KEY} requires a distinct project team for each group.`,
        );
      }
    }
  }

  return connections;
}

const connections: ReadonlyMap<string, Connection> = readConfig();

export function getScimConnection(key: string): Connection | undefined {
  return EnterpriseEdition.isLoaded() ? undefined : connections.get(key);
}

const OAUTH_PREFIX: string = "galenius-scim";
const OAUTH_TOKEN_PATTERN: RegExp =
  /^galenius-scim\.(\d{13})\.([A-Za-z0-9_-]{43})$/;
const BEARER_PATTERN: RegExp = /^Bearer ([!-~]+)$/i;
export const SCIM_TOKEN_LIFETIME_SECONDS: number = 3600;

function signCredential(
  connection: Connection,
  scope: string,
  value: string,
): Buffer {
  return createHmac("sha256", String(EncryptionSecret))
    .update(
      JSON.stringify([
        OAUTH_PREFIX,
        scope,
        connection.tokenSha256,
        connection.oauthClient?.secretSha256,
        value,
      ]),
    )
    .digest();
}

export function acceptsClientSecret(
  connection: Connection,
  clientId: unknown,
  clientSecret: unknown,
): boolean {
  const client: Connection["oauthClient"] = connection.oauthClient;
  if (
    !client ||
    clientId !== client.id ||
    typeof clientSecret !== "string" ||
    clientSecret.length < 32 ||
    clientSecret.length > 1024
  ) {
    return false;
  }
  return timingSafeEqual(
    createHash("sha256").update(clientSecret).digest(),
    Buffer.from(client.secretSha256, "hex"),
  );
}

export function issueScimAccessToken(
  connection: Connection,
  key: string,
  now: number = Date.now(),
): string {
  const expiresMs: string = String(now + SCIM_TOKEN_LIFETIME_SECONDS * 1000);
  return [
    OAUTH_PREFIX,
    expiresMs,
    signCredential(connection, key, expiresMs).toString("base64url"),
  ].join(".");
}

function acceptsIssuedToken(
  bearer: string,
  connection: Connection,
  key: string,
): boolean {
  if (!connection.oauthClient) {
    return false;
  }
  const token: RegExpExecArray | null = OAUTH_TOKEN_PATTERN.exec(bearer);
  if (!token?.[1] || !token[2] || Number(token[1]) <= Date.now()) {
    return false;
  }
  const actual: Buffer = Buffer.from(token[2], "base64url");
  return timingSafeEqual(actual, signCredential(connection, key, token[1]));
}

export function acceptsBearer(
  authorization: string | undefined,
  connection: Connection,
  key: string = "",
): boolean {
  if (!authorization || authorization.length > 1024) {
    return false;
  }

  const bearer: string | undefined = BEARER_PATTERN.exec(authorization)?.[1];
  if (!bearer || bearer.length < 32) {
    return false;
  }

  return (
    acceptsIssuedToken(bearer, connection, key) ||
    timingSafeEqual(
      createHash("sha256").update(bearer).digest(),
      Buffer.from(connection.tokenSha256, "hex"),
    )
  );
}
