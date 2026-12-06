import {
  getClickhouseDiagnostics,
  getClickhouseStats,
  getClickhouseTelemetryIngestion,
  getDiagnosticLogs,
  getPostgresClusterHealth,
  getPostgresDiagnostics,
  getPostgresDoctorHealth,
  getQueueDiagnostics,
  getQueueRedisStats,
  getRedisStats,
} from "./AdminHealthProbes";
import { applyRolePolicy } from "./CommunityRolePolicy";
import { getTeamCompliance } from "./CommunityTeamCompliance";
import AuditLog from "Common/Models/AnalyticsModels/AuditLog";
import AuditLogService from "Common/Server/Services/AuditLogService";
import AuditQuery from "Common/Server/Types/AnalyticsDatabase/Query";
import { communityAuditHistoryEnabled } from "Common/Server/Utils/AuditLog/CommunityAuditRecorder";
import InBetween from "Common/Types/BaseDatabase/InBetween";
import SortOrder from "Common/Types/BaseDatabase/SortOrder";
import ObjectID from "Common/Types/ObjectID";
import EnterpriseEdition from "Common/Server/Enterprise/EnterpriseEdition";
import { IsBillingEnabled } from "Common/Server/EnvironmentConfig";
import MasterAdminAuthorization from "Common/Server/Middleware/MasterAdminAuthorization";
import UserAuthorization from "Common/Server/Middleware/UserAuthorization";
import Express, {
  ExpressRequest,
  ExpressResponse,
  ExpressRouter,
  NextFunction,
} from "Common/Server/Utils/Express";
import { withReadTimeout } from "Common/Server/Utils/InstanceHealth/InstanceCapacity";
import {
  runCommunityClickhouseQuery,
  runCommunityPostgresQuery,
  runCommunityValkeyQuery,
} from "Common/Server/Utils/InstanceHealth/CommunityDatabaseQuery";
import Response from "Common/Server/Utils/Response";
import BadDataException from "Common/Types/Exception/BadDataException";
import NotFoundException from "Common/Types/Exception/NotFoundException";
import { JSONObject, JSONValue } from "Common/Types/JSON";

type Cell = string | number | boolean | null;

interface Diagnostic {
  id: string;
  label: string;
  description: string;
  run: () => Promise<JSONValue>;
}

type HealthState = "healthy" | "degraded" | "unavailable";

interface HealthCheck {
  id: string;
  label: string;
  status: HealthState;
  durationMs: number;
  details: string;
}

const DIAGNOSTICS: ReadonlyArray<Diagnostic> = [
  {
    id: "postgres",
    label: "PostgreSQL",
    description:
      "Database connections, replication, transaction age and lock waits.",
    run: getPostgresDiagnostics,
  },
  {
    id: "postgres-cluster",
    label: "PostgreSQL cluster",
    description: "Primary and replica health.",
    run: getPostgresClusterHealth,
  },
  {
    id: "valkey",
    label: "Valkey",
    description: "Memory, clients and persistence for the primary cache.",
    run: getRedisStats,
  },
  {
    id: "queue-valkey",
    label: "Queue Valkey",
    description: "Health of the separate queue cache, when configured.",
    run: getQueueRedisStats,
  },
  {
    id: "queues",
    label: "Background queues",
    description: "Job counts, processing delays and recent failures.",
    run: getQueueDiagnostics,
  },
  {
    id: "clickhouse",
    label: "ClickHouse cluster",
    description: "Disk, replica and mutation health for telemetry storage.",
    run: getClickhouseDiagnostics,
  },
  {
    id: "ingestion",
    label: "Telemetry ingestion",
    description: "Recent log, trace and metric ingestion counts.",
    run: getClickhouseTelemetryIngestion,
  },
  {
    id: "logs",
    label: "Diagnostic logs",
    description:
      "Recent application and datastore diagnostic messages with known secret formats removed.",
    run: getDiagnosticLogs,
  },
];

const MAX_ROWS: number = 250;
const MAX_CELL_LENGTH: number = 2000;
const HEALTH_CACHE_MS: number = 5000;

let cachedHealth: { validUntil: number; data: JSONObject } | null = null;
let healthInProgress: Promise<JSONObject> | null = null;
const diagnosticsInProgress: Map<string, Promise<JSONObject>> = new Map();

export function formatDiagnostic(id: string, value: JSONValue): JSONObject {
  const rows: Array<Array<Cell>> = [];
  let truncated: boolean = false;

  function append(path: string, current: JSONValue, depth: number): void {
    if (rows.length >= MAX_ROWS || depth > 12) {
      truncated = true;
      return;
    }

    if (typeof current === "object" && current !== null) {
      const pairs: Array<[string, JSONValue]> = Object.entries(current);
      if (pairs.length === 0) {
        rows.push([path, Array.isArray(current) ? "[]" : "{}"]);
        return;
      }

      for (const [key, child] of pairs) {
        append(path ? `${path}.${key}` : key, child, depth + 1);
        if (rows.length >= MAX_ROWS) {
          truncated = true;
          break;
        }
      }

      return;
    }

    if (typeof current === "string" && current.length > MAX_CELL_LENGTH) {
      truncated = true;
      rows.push([path, current.slice(0, MAX_CELL_LENGTH)]);
      return;
    }

    rows.push([path || "value", current ?? null]);
  }

  append("", value, 0);
  return { id, columns: ["Metric", "Value"], rows, truncated };
}

function statusCheck(
  connected: boolean,
  degraded: boolean,
): Pick<HealthCheck, "status" | "details"> {
  if (!connected) {
    return {
      status: "unavailable",
      details: "The service did not return a health reading.",
    };
  }

  return degraded
    ? {
        status: "degraded",
        details: "Review the diagnostics for elevated usage or active errors.",
      }
    : {
        status: "healthy",
        details: "The connectivity and health checks passed.",
      };
}

async function timedCheck(
  id: string,
  label: string,
  run: () => Promise<Pick<HealthCheck, "status" | "details">>,
): Promise<HealthCheck> {
  const start: number = Date.now();
  let result: Pick<HealthCheck, "status" | "details">;
  try {
    result = await withReadTimeout(label, run);
  } catch {
    result = statusCheck(false, false);
  }

  return { id, label, durationMs: Date.now() - start, ...result };
}

async function getHealth(): Promise<JSONObject> {
  if (cachedHealth && cachedHealth.validUntil > Date.now()) {
    return cachedHealth.data;
  }

  if (healthInProgress) {
    return await healthInProgress;
  }

  healthInProgress = Promise.all([
    timedCheck(
      "postgres",
      "PostgreSQL",
      async (): Promise<Pick<HealthCheck, "status" | "details">> => {
        const snapshot: Awaited<ReturnType<typeof getPostgresDoctorHealth>> =
          await getPostgresDoctorHealth();
        return statusCheck(
          typeof snapshot?.maxConnections === "number",
          (snapshot?.waitingOnLock || 0) > 0 ||
            Boolean(
              snapshot?.maxConnections &&
                (snapshot.totalConnections || 0) / snapshot.maxConnections >=
                  0.9,
            ),
        );
      },
    ),
    timedCheck(
      "valkey",
      "Valkey",
      async (): Promise<Pick<HealthCheck, "status" | "details">> => {
        const snapshot: JSONObject = await getRedisStats();
        const used: number = Number(snapshot["usedMemoryInBytes"]);
        const max: number = Number(snapshot["maxMemoryInBytes"]);
        return statusCheck(
          snapshot["connected"] === true,
          (max > 0 && used / max >= 0.9) ||
            snapshot["rdbLastBgsaveStatus"] === "err" ||
            (snapshot["aofEnabled"] === true &&
              snapshot["aofLastWriteStatus"] === "err"),
        );
      },
    ),
    timedCheck(
      "clickhouse",
      "ClickHouse",
      async (): Promise<Pick<HealthCheck, "status" | "details">> => {
        const snapshot: JSONObject = await getClickhouseStats();
        const total: number = Number(snapshot["diskTotalInBytes"]);
        const available: number = Number(snapshot["diskFreeInBytes"]);
        return statusCheck(
          snapshot["connected"] === true,
          total > 0 && available / total <= 0.1,
        );
      },
    ),
  ])
    .then((checks: Array<HealthCheck>): JSONObject => {
      const data: JSONObject = {
        generatedAt: new Date().toISOString(),
        checks: checks.map((check: HealthCheck): JSONObject => {
          return { ...check };
        }),
        queries: DIAGNOSTICS.map(
          ({ id, label, description }: Diagnostic): JSONObject => {
            return {
              id,
              label,
              description,
            };
          },
        ),
      };
      cachedHealth = { validUntil: Date.now() + HEALTH_CACHE_MS, data };
      return data;
    })
    .finally((): void => {
      healthInProgress = null;
    });

  return await healthInProgress;
}

async function runDiagnostic(diagnostic: Diagnostic): Promise<JSONObject> {
  const existing: Promise<JSONObject> | undefined = diagnosticsInProgress.get(
    diagnostic.id,
  );
  if (existing) {
    return await existing;
  }

  const pending: Promise<JSONObject> = diagnostic
    .run()
    .then((result: JSONValue): JSONObject => {
      return formatDiagnostic(diagnostic.id, result);
    })
    .finally((): void => {
      diagnosticsInProgress.delete(diagnostic.id);
    });
  diagnosticsInProgress.set(diagnostic.id, pending);

  return await pending;
}

function assertCommunity(): void {
  if (IsBillingEnabled || EnterpriseEdition.isLoaded()) {
    throw new NotFoundException("Community operations are unavailable.");
  }
}

function auditDate(value: unknown, fallback: Date): Date {
  if (value === undefined) {
    return fallback;
  }
  const parsed: Date = new Date(String(value));
  if (typeof value !== "string" || !Number.isFinite(parsed.getTime())) {
    throw new BadDataException("Provide dates in ISO 8601 format.");
  }
  return parsed;
}

function auditFilter(request: ExpressRequest): AuditQuery<AuditLog> {
  const end: Date = auditDate(request.query["end"], new Date());
  const start: Date = auditDate(
    request.query["start"],
    new Date(end.getTime() - 24 * 60 * 60 * 1000),
  );
  if (
    end < start ||
    end.getTime() - start.getTime() > 31 * 24 * 60 * 60 * 1000
  ) {
    throw new BadDataException("Choose a date range of up to 31 days.");
  }

  const query: AuditQuery<AuditLog> = { createdAt: new InBetween(start, end) };
  for (const column of ["projectId", "resourceId", "userId"] as const) {
    const value: unknown = request.query[column];
    if (value !== undefined) {
      if (typeof value !== "string" || !ObjectID.isValidUUID(value)) {
        throw new BadDataException(`${column} must be a UUID.`);
      }
      query[column] = new ObjectID(value);
    }
  }
  const action: unknown = request.query["action"];
  if (action !== undefined) {
    if (typeof action !== "string" || action.length > 64 || !action.trim()) {
      throw new BadDataException("action must be a short string.");
    }
    query.action = action;
  }
  return query;
}

export function auditLimit(value: unknown, asCsv: boolean): number {
  if (value === undefined) {
    return asCsv ? 1000 : 250;
  }
  const digits: RegExp = /^[0-9]+$/;
  const limit: number =
    typeof value === "string" && digits.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
    throw new BadDataException("limit must be an integer from 1 to 1000.");
  }
  return limit;
}

const AUDIT_COLUMNS: ReadonlyArray<string> = [
  "Time",
  "Project ID",
  "Resource type",
  "Resource ID",
  "Action",
  "User ID",
  "API key ID",
  "Workflow ID",
  "MCP grant ID",
];

function auditRow(entry: AuditLog): Array<Cell> {
  return [
    entry.createdAt?.toISOString() ?? null,
    entry.projectId?.toString() ?? null,
    entry.resourceType ?? null,
    entry.resourceId?.toString() ?? null,
    entry.action ?? null,
    entry.userId?.toString() ?? null,
    entry.apiKeyId?.toString() ?? null,
    entry.workflowId?.toString() ?? null,
    entry.mcpOAuthGrantId?.toString() ?? null,
  ];
}

function csvCell(value: Cell): string {
  const typed: string = value === null ? "" : String(value);
  const formula: RegExp = /^[\s]*[=+@-]/;
  const escaped: string = formula.test(typed) ? "'" + typed : typed;
  return '"' + escaped.replace(/"/g, '""') + '"';
}

const router: ExpressRouter = Express.getRouter();

router.get(
  "/health",
  MasterAdminAuthorization.isAuthorizedMasterAdminMiddleware,
  async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      assertCommunity();
      res.setHeader("Cache-Control", "no-store");
      return Response.sendJsonObjectResponse(req, res, await getHealth());
    } catch (error) {
      return next(error);
    }
  },
);

router.post(
  "/query",
  MasterAdminAuthorization.isAuthorizedMasterAdminMiddleware,
  async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      assertCommunity();
      const id: unknown = (req.body as JSONObject | undefined)?.["id"];
      const diagnostic: Diagnostic | undefined = DIAGNOSTICS.find(
        (item: Diagnostic): boolean => {
          return item.id === id;
        },
      );
      if (!diagnostic) {
        throw new BadDataException("Choose a diagnostic from the catalog.");
      }

      res.setHeader("Cache-Control", "no-store");
      return Response.sendJsonObjectResponse(
        req,
        res,
        await withReadTimeout(diagnostic.label, (): Promise<JSONObject> => {
          return runDiagnostic(diagnostic);
        }),
      );
    } catch (error) {
      return next(error);
    }
  },
);

router.get(
  "/audit",
  MasterAdminAuthorization.isAuthorizedMasterAdminMiddleware,
  async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      assertCommunity();
      if (!communityAuditHistoryEnabled()) {
        throw new NotFoundException("Community audit history is disabled.");
      }

      const asCsv: boolean = req.query["format"] === "csv";
      const limit: number = auditLimit(req.query["limit"], asCsv);
      const skip: number = Number(req.query["skip"] ?? 0);
      if (!Number.isSafeInteger(skip) || skip < 0 || skip > 10000) {
        throw new BadDataException("skip must be an integer from 0 to 10000.");
      }
      const query: AuditQuery<AuditLog> = auditFilter(req);
      const entries: Array<AuditLog> = await withReadTimeout(
        "Audit history",
        (): Promise<Array<AuditLog>> => {
          return AuditLogService.findBy({
            query,
            select: {
              createdAt: true,
              projectId: true,
              resourceType: true,
              resourceId: true,
              action: true,
              userId: true,
              apiKeyId: true,
              workflowId: true,
              mcpOAuthGrantId: true,
            },
            sort: {
              createdAt: SortOrder.Descending,
              _id: SortOrder.Descending,
            },
            skip,
            limit: limit + 1,
            props: { isRoot: true },
          });
        },
      );
      const rows: Array<Array<Cell>> = entries.slice(0, limit).map(auditRow);
      res.setHeader("Cache-Control", "no-store");
      if (asCsv) {
        const csv: string = [AUDIT_COLUMNS, ...rows]
          .map((row: ReadonlyArray<Cell>): string => {
            return row.map(csvCell).join(",");
          })
          .join("\r\n");
        res.type("text/csv").attachment("galenius-audit.csv").send(csv);
        return;
      }
      return Response.sendJsonObjectResponse(req, res, {
        columns: [...AUDIT_COLUMNS],
        rows,
        truncated: entries.length > limit,
      });
    } catch (error) {
      return next(error);
    }
  },
);

router.get(
  "/team-compliance/:teamId",
  MasterAdminAuthorization.isAuthorizedMasterAdminMiddleware,
  async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      assertCommunity();
      const teamId: unknown = req.params["teamId"];
      const offset: number = Number(req.query["offset"] ?? 0);
      if (
        typeof teamId !== "string" ||
        !ObjectID.isValidUUID(teamId) ||
        !Number.isSafeInteger(offset) ||
        offset < 0
      ) {
        throw new BadDataException("Provide a team UUID and a valid offset.");
      }

      res.setHeader("Cache-Control", "no-store");
      return Response.sendJsonObjectResponse(
        req,
        res,
        await withReadTimeout("Team compliance", (): Promise<JSONObject> => {
          return getTeamCompliance(teamId.toLowerCase(), offset);
        }),
      );
    } catch (error) {
      return next(error);
    }
  },
);

router.post(
  "/roles/:projectId/apply",
  MasterAdminAuthorization.isAuthorizedMasterAdminMiddleware,
  async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      assertCommunity();
      const projectId: unknown = req.params["projectId"];
      if (typeof projectId !== "string" || !ObjectID.isValidUUID(projectId)) {
        throw new BadDataException("Provide a project UUID.");
      }
      await MasterAdminAuthorization.assertSessionConfirmed(req);
      const session: Awaited<
        ReturnType<typeof UserAuthorization.readRequestSession>
      > = await UserAuthorization.readRequestSession(req);
      if (session.kind !== "user" || !session.session.userId) {
        throw new NotFoundException("The master admin session is unavailable.");
      }
      res.setHeader("Cache-Control", "no-store");
      return Response.sendJsonObjectResponse(
        req,
        res,
        await applyRolePolicy(
          new ObjectID(projectId.toLowerCase()),
          new ObjectID(session.session.userId.toString()),
        ),
      );
    } catch (error) {
      return next(error);
    }
  },
);

router.post(
  "/database-query",
  MasterAdminAuthorization.isAuthorizedMasterAdminMiddleware,
  async (
    req: ExpressRequest,
    res: ExpressResponse,
    next: NextFunction,
  ): Promise<void> => {
    try {
      assertCommunity();
      const body: JSONObject = (req.body as JSONObject | undefined) || {};
      const engine: unknown = body["engine"];
      let result: JSONObject;
      if (engine === "postgres") {
        result = await runCommunityPostgresQuery(body["statement"]);
      } else if (engine === "clickhouse") {
        result = await runCommunityClickhouseQuery(body["statement"]);
      } else if (engine === "valkey") {
        result = await runCommunityValkeyQuery(body["command"]);
      } else {
        throw new BadDataException("Choose PostgreSQL, ClickHouse or Valkey.");
      }

      res.setHeader("Cache-Control", "no-store");
      return Response.sendJsonObjectResponse(req, res, result);
    } catch (error) {
      return next(error);
    }
  },
);

export default router;
