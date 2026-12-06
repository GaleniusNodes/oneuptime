import {
  acceptsBearer,
  acceptsClientSecret,
  Connection,
  getScimConnection,
  issueScimAccessToken,
  SCIM_TOKEN_LIFETIME_SECONDS,
} from "./Config";
import Directory, { ScimKind } from "./Directory";
import {
  applyPatch,
  listResponse,
  projectResource,
  readGroup,
  readUser,
  SCIM_CORE,
  SCIM_MESSAGES,
  ScimProblem,
  UserResourceData,
} from "./Protocol";
import { Host, HttpProtocol } from "Common/Server/EnvironmentConfig";
import { CommunityScimResource } from "Common/Server/Infrastructure/Postgres/CommunityScimResource";
import Express, {
  ExpressJson,
  ExpressUrlEncoded,
  ExpressRequest,
  ExpressResponse,
  ExpressRouter,
  NextFunction,
  RequestHandler,
} from "Common/Server/Utils/Express";
import logger from "Common/Server/Utils/Logger";
import { JSONObject } from "Common/Types/JSON";

const router: ExpressRouter = Express.getRouter();
const base: string = "/api/community-scim/v2";
const MIME: string = "application/scim+json";

type Context = {
  req: ExpressRequest;
  res: ExpressResponse;
  key: string;
  connection: Connection;
  directory: Directory;
};
type Handler = (context: Context) => Promise<void> | void;

function reply(res: ExpressResponse, status: number, body: JSONObject): void {
  res.status(status).type(MIME).send(JSON.stringify(body));
}

function problem(res: ExpressResponse, error: unknown): void {
  const err: ScimProblem =
    error instanceof ScimProblem
      ? error
      : new ScimProblem(
          500,
          "The provisioning request could not be completed.",
        );
  if (!(error instanceof ScimProblem)) {
    logger.warn(
      "A Community SCIM request failed inside the provisioning service.",
    );
  }

  if (err.status === 401) {
    res.setHeader("WWW-Authenticate", "Bearer");
  }

  reply(res, err.status, {
    schemas: [SCIM_MESSAGES + "Error"],
    status: String(err.status),
    detail: err.message,
    ...(err.scimType ? { scimType: err.scimType } : {}),
  });
}

function endpoint(
  handler: Handler,
): (req: ExpressRequest, res: ExpressResponse) => Promise<void> {
  return async (req: ExpressRequest, res: ExpressResponse): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    try {
      const key: string = String(req.params["connection"] || "");
      const connection: Connection | undefined = getScimConnection(key);
      if (
        !connection ||
        !acceptsBearer(req.get("authorization"), connection, key)
      ) {
        throw new ScimProblem(
          401,
          "A valid provisioning bearer token is required.",
        );
      }

      const directory: Directory = new Directory(key, connection);
      await directory.validateTarget();
      await handler({ req, res, key, connection, directory });
    } catch (error) {
      const code: unknown =
        (
          error as
            | { code?: string; driverError?: { code?: string } }
            | undefined
        )?.driverError?.code ?? (error as { code?: string } | undefined)?.code;
      problem(
        res,
        code === "23505"
          ? new ScimProblem(
              409,
              "A resource with that name or external ID already exists.",
              "uniqueness",
            )
          : error,
      );
    }
  };
}

function location(key: string, path: string): string {
  return `${HttpProtocol}://${Host}${base}/${key}${path}`;
}

function stringQuery(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length > 1000) {
    throw new ScimProblem(
      400,
      "The query parameter must be a short string.",
      "invalidValue",
    );
  }
  return value;
}

function readPage(
  value: unknown,
  fallback: number,
  maximum: number,
  minimum: number,
): number {
  const raw: string | undefined = stringQuery(value);
  if (raw === undefined) {
    return fallback;
  }
  const integer: RegExp = /^-?\d+$/;
  if (!integer.test(raw)) {
    throw new ScimProblem(
      400,
      "Pagination parameters must be integers.",
      "invalidValue",
    );
  }
  return Math.max(minimum, Math.min(Number(raw), maximum));
}

export function readScimFilter(
  value: unknown,
  kind: ScimKind,
): { attribute: string; value: string } | null {
  const raw: string | undefined = stringQuery(value);
  if (!raw) {
    return null;
  }

  const filterExpression: RegExp =
    /^(\w+(?:\.\w+)?)\s+eq\s+("(?:[^"\\]|\\.)*")$/i;
  const match: RegExpExecArray | null = filterExpression.exec(raw.trim());
  const attribute: string | undefined = match?.[1]?.toLowerCase();
  const allowed: Array<string> =
    kind === "User"
      ? ["username", "externalid", "emails.value"]
      : ["displayname", "externalid"];
  if (!attribute || !match?.[2] || !allowed.includes(attribute)) {
    throw new ScimProblem(
      400,
      "Use equality filters on the resource name, externalId, or user email.",
      "invalidFilter",
    );
  }
  try {
    return { attribute, value: JSON.parse(match[2]) as string };
  } catch {
    throw new ScimProblem(
      400,
      "The filter contains an invalid string literal.",
      "invalidFilter",
    );
  }
}

function render(context: Context, resource: CommunityScimResource): JSONObject {
  return projectResource(
    resource,
    location(context.key, `/${resource.kind}s/${resource.id}`),
  );
}

function advertisedKinds(connection: Connection): Array<ScimKind> {
  return connection.kind === "project" ? ["User", "Group"] : ["User"];
}

function assertKind(context: Context, kind: ScimKind): void {
  if (!advertisedKinds(context.connection).includes(kind)) {
    throw new ScimProblem(
      404,
      "This resource type is unavailable for this connection.",
    );
  }
}

function parseResource(kind: ScimKind, data: unknown): UserResourceData {
  return kind === "User" ? readUser(data) : readGroup(data);
}

const parseJson: RequestHandler = ExpressJson({
  type: ["application/json", MIME],
  limit: 65536,
});

router.use(
  "/:connection",
  (req: ExpressRequest, res: ExpressResponse, next: NextFunction): void => {
    parseJson(req, res, (error?: unknown): void => {
      if (error) {
        const tooLarge: boolean =
          typeof error === "object" &&
          "status" in error &&
          error.status === 413;
        problem(
          res,
          new ScimProblem(
            tooLarge ? 413 : 400,
            "Send a valid SCIM JSON body within the request size limit.",
            "invalidSyntax",
          ),
        );
        return;
      }
      next();
    });
  },
);

router.post(
  "/:connection/oauth/token",
  ExpressUrlEncoded({ extended: false, limit: 4096 }),
  (req: ExpressRequest, res: ExpressResponse): void => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");
    const key: string = String(req.params["connection"] || "");
    const connection: Connection | undefined = getScimConnection(key);
    const body: JSONObject = (req.body as JSONObject | undefined) || {};
    const auth: string = req.get("authorization") || "";
    const basicPattern: RegExp = /^Basic ([A-Za-z0-9+/=]+)$/i;
    const basic: RegExpExecArray | null = basicPattern.exec(auth);
    let username: unknown = body["client_id"];
    let secret: unknown = body["client_secret"];

    if (auth) {
      try {
        if (!basic?.[1] || basic[1].length > 2048) {
          throw new Error("Invalid authorization");
        }
        const decoded: string = Buffer.from(basic[1], "base64").toString(
          "utf8",
        );
        const split: number = decoded.indexOf(":");
        if (split < 1) {
          throw new Error("Invalid client credentials");
        }
        username = decodeURIComponent(decoded.slice(0, split));
        secret = decodeURIComponent(decoded.slice(split + 1));
      } catch {
        res.setHeader("WWW-Authenticate", "Basic");
        res.status(401).json({ error: "invalid_client" });
        return;
      }
    }

    if (!connection || !acceptsClientSecret(connection, username, secret)) {
      res.setHeader("WWW-Authenticate", "Basic");
      res.status(401).json({ error: "invalid_client" });
      return;
    }
    if (body["grant_type"] !== "client_credentials") {
      res.status(400).json({ error: "unsupported_grant_type" });
      return;
    }
    res.json({
      access_token: issueScimAccessToken(connection, key),
      token_type: "Bearer",
      expires_in: SCIM_TOKEN_LIFETIME_SECONDS,
    });
  },
);

router.get(
  "/:connection/ServiceProviderConfig",
  endpoint(({ res }: Context): void => {
    reply(res, 200, {
      schemas: [SCIM_CORE + "ServiceProviderConfig"],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: "oauthbearertoken",
          name: "Bearer token",
          description:
            "An operator-configured token for this provisioning connection.",
          specUri: "https://www.rfc-editor.org/rfc/rfc6750",
          primary: true,
        },
      ],
    });
  }),
);

function resourceTypes(context: Context): Array<JSONObject> {
  return advertisedKinds(context.connection).map(
    (kind: ScimKind): JSONObject => {
      return {
        schemas: [SCIM_CORE + "ResourceType"],
        id: kind,
        name: kind,
        endpoint: `/${kind}s`,
        schema: SCIM_CORE + kind,
        meta: {
          resourceType: "ResourceType",
          location: location(context.key, `/ResourceTypes/${kind}`),
        },
      };
    },
  );
}

function schemas(context: Context): Array<JSONObject> {
  return advertisedKinds(context.connection).map(
    (kind: ScimKind): JSONObject => {
      return {
        schemas: [SCIM_CORE + "Schema"],
        id: SCIM_CORE + kind,
        name: kind,
        attributes:
          kind === "User"
            ? [
                {
                  name: "userName",
                  type: "string",
                  required: true,
                  multiValued: false,
                  mutability: "readWrite",
                },
                {
                  name: "active",
                  type: "boolean",
                  required: false,
                  multiValued: false,
                  mutability: "readWrite",
                },
                {
                  name: "displayName",
                  type: "string",
                  required: false,
                  multiValued: false,
                  mutability: "readWrite",
                },
                {
                  name: "name",
                  type: "complex",
                  required: false,
                  multiValued: false,
                  mutability: "readWrite",
                },
                {
                  name: "emails",
                  type: "complex",
                  required: false,
                  multiValued: true,
                  mutability: "immutable",
                },
              ]
            : [
                {
                  name: "displayName",
                  type: "string",
                  required: true,
                  multiValued: false,
                  mutability: "readWrite",
                },
                {
                  name: "members",
                  type: "complex",
                  required: false,
                  multiValued: true,
                  mutability: "readWrite",
                },
              ],
        meta: {
          resourceType: "Schema",
          location: location(context.key, `/Schemas/${SCIM_CORE}${kind}`),
        },
      };
    },
  );
}

function registerCatalog(
  path: "ResourceTypes" | "Schemas",
  read: (context: Context) => Array<JSONObject>,
): void {
  router.get(
    `/:connection/${path}`,
    endpoint((context: Context): void => {
      const values: Array<JSONObject> = read(context);
      reply(context.res, 200, listResponse(values, values.length, 1));
    }),
  );

  router.get(
    `/:connection/${path}/:id`,
    endpoint((context: Context): void => {
      const item: JSONObject | undefined = read(context).find(
        (value: JSONObject): boolean => {
          return value["id"] === context.req.params["id"];
        },
      );
      if (!item) {
        throw new ScimProblem(404, "The catalog resource was not found.");
      }
      reply(context.res, 200, item);
    }),
  );
}

registerCatalog("ResourceTypes", resourceTypes);
registerCatalog("Schemas", schemas);

for (const kind of ["User", "Group"] as const) {
  const collection: string = `/:connection/${kind}s`;
  const item: string = `${collection}/:id`;

  router.get(
    collection,
    endpoint(async (context: Context): Promise<void> => {
      assertKind(context, kind);
      const start: number = readPage(
        context.req.query["startIndex"],
        1,
        Number.MAX_SAFE_INTEGER,
        1,
      );
      const count: number = readPage(context.req.query["count"], 100, 200, 0);
      const { rows, total } = await context.directory.list(
        kind,
        start,
        count,
        readScimFilter(context.req.query["filter"], kind),
      );
      reply(
        context.res,
        200,
        listResponse(
          rows.map((resource: CommunityScimResource): JSONObject => {
            return render(context, resource);
          }),
          total,
          start,
        ),
      );
    }),
  );

  router.get(
    item,
    endpoint(async (context: Context): Promise<void> => {
      assertKind(context, kind);
      reply(
        context.res,
        200,
        render(
          context,
          await context.directory.read(kind, String(context.req.params["id"])),
        ),
      );
    }),
  );

  router.post(
    collection,
    endpoint(async (context: Context): Promise<void> => {
      assertKind(context, kind);
      const resource: CommunityScimResource = await context.directory.serial(
        (checkLock: () => void): Promise<CommunityScimResource> => {
          return context.directory.create(
            kind,
            parseResource(kind, context.req.body),
            checkLock,
          );
        },
      );
      context.res.setHeader(
        "Location",
        location(context.key, `/${kind}s/${resource.id}`),
      );
      reply(context.res, 201, render(context, resource));
    }),
  );

  const write: (isPatch: boolean) => Handler = (isPatch: boolean): Handler => {
    return async (context: Context): Promise<void> => {
      assertKind(context, kind);
      const resource: CommunityScimResource = await context.directory.serial(
        async (checkLock: () => void): Promise<CommunityScimResource> => {
          const old: CommunityScimResource = await context.directory.read(
            kind,
            String(context.req.params["id"]),
          );
          const data: unknown = isPatch
            ? applyPatch(old, context.req.body)
            : context.req.body;
          return await context.directory.save(
            old,
            parseResource(kind, data),
            checkLock,
          );
        },
      );
      reply(context.res, 200, render(context, resource));
    };
  };

  router.put(item, endpoint(write(false)));
  router.patch(item, endpoint(write(true)));

  router.delete(
    item,
    endpoint(async (context: Context): Promise<void> => {
      assertKind(context, kind);
      await context.directory.serial(
        async (checkLock: () => void): Promise<void> => {
          const resource: CommunityScimResource = await context.directory.read(
            kind,
            String(context.req.params["id"]),
          );
          await context.directory.remove(resource, checkLock);
        },
      );
      context.res.status(204).end();
    }),
  );
}

export default router;
