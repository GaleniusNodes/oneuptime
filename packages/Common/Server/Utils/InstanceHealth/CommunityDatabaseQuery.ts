import { Client, FieldDef, QueryArrayResult, QueryResult } from "pg";
import {
  createClient,
  ClickHouseClient,
  ResponseJSON,
  ResultSet,
} from "@clickhouse/client";
import Redis from "ioredis";
import BadDataException from "../../../Types/Exception/BadDataException";
import NotFoundException from "../../../Types/Exception/NotFoundException";
import { JSONObject } from "../../../Types/JSON";

const MAX_ROWS: number = 250;
const MAX_COLUMNS: number = 40;
const MAX_SQL_LENGTH: number = 16384;
const STATEMENT_TIMEOUT: number = 3000;
const SELECT_STATEMENT: RegExp = /^select\b/i;
let active: boolean = false;
let clickhouseActive: boolean = false;
let valkeyActive: boolean = false;

type Cell = string | number | boolean | null;

function boundedResult(
  columns: Array<string>,
  rows: Array<Array<unknown>>,
): JSONObject {
  return {
    columns: columns.slice(0, MAX_COLUMNS),
    rows: rows.slice(0, MAX_ROWS).map((row: Array<unknown>): Array<Cell> => {
      return row.slice(0, MAX_COLUMNS).map((cell: unknown): Cell => {
        if (
          cell === null ||
          typeof cell === "boolean" ||
          typeof cell === "number"
        ) {
          return cell;
        }
        if (typeof cell === "string") {
          return cell.slice(0, 2000);
        }
        return JSON.stringify(cell)?.slice(0, 2000) ?? "";
      });
    }),
    truncated: rows.length > MAX_ROWS || columns.length > MAX_COLUMNS,
  };
}

function checkQuery(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_SQL_LENGTH) {
    throw new BadDataException("Provide a SELECT statement.");
  }
  const sql: string = value.trim().replace(/;$/, "");
  if (!SELECT_STATEMENT.test(sql) || sql.includes(";") || sql.includes("\0")) {
    throw new BadDataException("Provide one SELECT statement.");
  }
  return sql;
}

export async function runCommunityPostgresQuery(
  value: unknown,
): Promise<JSONObject> {
  const connectionString: string | undefined =
    process.env["ONEUPTIME_COMMUNITY_POSTGRES_QUERY_URL"];
  if (!connectionString) {
    throw new NotFoundException(
      "Independent PostgreSQL query access is disabled.",
    );
  }
  const sql: string = checkQuery(value);
  if (active) {
    throw new BadDataException(
      "A PostgreSQL query is already running. Retry shortly.",
    );
  }

  const client: Client = new Client({
    connectionString,
    application_name: "galenius-community-query",
    connectionTimeoutMillis: 2500,
    query_timeout: STATEMENT_TIMEOUT + 1000,
    statement_timeout: STATEMENT_TIMEOUT,
    lock_timeout: 1000,
  });
  active = true;
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    const role: QueryResult<{ readonly: boolean }> = await client.query<{
      readonly: boolean;
    }>(
      `SELECT NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
         AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE oid <> r.oid AND pg_has_role(r.oid, oid, 'MEMBER'))
         AND current_setting('default_transaction_read_only') = 'on'
         AS readonly FROM pg_roles r WHERE rolname = current_user`,
    );
    if (!role.rows[0]?.readonly) {
      throw new BadDataException(
        "Configure an isolated read-only PostgreSQL login for the query console.",
      );
    }

    const result: QueryArrayResult<unknown[]> = await client.query({
      name: "galenius-community-query",
      text: `SELECT * FROM (${sql}\n) AS result LIMIT ${MAX_ROWS + 1}`,
      rowMode: "array",
    });
    return boundedResult(
      result.fields.map((field: FieldDef): string => {
        return field.name;
      }),
      result.rows,
    );
  } catch (error) {
    if (error instanceof BadDataException) {
      throw error;
    }
    throw new BadDataException(
      "PostgreSQL could not complete the read-only query.",
    );
  } finally {
    try {
      await client.end();
    } finally {
      active = false;
    }
  }
}

export async function runCommunityClickhouseQuery(
  value: unknown,
): Promise<JSONObject> {
  const url: string | undefined =
    process.env["ONEUPTIME_COMMUNITY_CLICKHOUSE_QUERY_URL"];
  if (!url) {
    throw new NotFoundException(
      "Independent ClickHouse query access is disabled.",
    );
  }
  const sql: string = checkQuery(value);
  if (clickhouseActive) {
    throw new BadDataException(
      "A ClickHouse query is already running. Retry shortly.",
    );
  }
  clickhouseActive = true;
  let client: ClickHouseClient | null = null;
  try {
    client = createClient({
      url,
      request_timeout: STATEMENT_TIMEOUT + 1000,
    });
    const profile: ResultSet<"JSONEachRow"> = await client.query({
      query: "SELECT value FROM system.settings WHERE name = 'readonly'",
      format: "JSONEachRow",
    });
    const settings: Array<{ value: string }> = await profile.json<{
      value: string;
    }>();
    if (settings[0]?.value !== "1") {
      throw new BadDataException(
        "Configure a ClickHouse login with a read-only settings profile.",
      );
    }

    const response: ResultSet<"JSONCompact"> = await client.query({
      query: `SELECT * FROM (${sql}\n) AS result LIMIT ${MAX_ROWS + 1}`,
      format: "JSONCompact",
    });
    const data: ResponseJSON<Array<unknown>> =
      await response.json<Array<unknown>>();
    if (!data.meta) {
      throw new BadDataException("ClickHouse returned no result columns.");
    }
    return boundedResult(
      data.meta.map((column: { name: string }): string => {
        return column.name;
      }),
      data.data,
    );
  } catch (error) {
    if (error instanceof BadDataException) {
      throw error;
    }
    throw new BadDataException(
      "ClickHouse could not complete the read-only query.",
    );
  } finally {
    try {
      await client?.close();
    } finally {
      clickhouseActive = false;
    }
  }
}

const KEY_COMMANDS: ReadonlySet<string> = new Set([
  "TYPE",
  "TTL",
  "PTTL",
  "STRLEN",
  "HLEN",
  "LLEN",
  "SCARD",
  "ZCARD",
  "XLEN",
]);
const SERVER_COMMANDS: ReadonlySet<string> = new Set([
  "PING",
  "DBSIZE",
  "INFO",
]);

export async function runCommunityValkeyQuery(
  value: unknown,
): Promise<JSONObject> {
  const url: string | undefined =
    process.env["ONEUPTIME_COMMUNITY_VALKEY_QUERY_URL"];
  if (!url) {
    throw new NotFoundException("Independent Valkey query access is disabled.");
  }
  const command: unknown = Array.isArray(value) ? value[0] : undefined;
  const name: string = typeof command === "string" ? command.toUpperCase() : "";
  const args: Array<unknown> = Array.isArray(value) ? value.slice(1) : [];
  if (
    (!KEY_COMMANDS.has(name) && !SERVER_COMMANDS.has(name)) ||
    args.length !== (KEY_COMMANDS.has(name) ? 1 : 0) ||
    args.some((arg: unknown): boolean => {
      return typeof arg !== "string" || arg.length > 512 || !arg;
    })
  ) {
    throw new BadDataException("Choose a supported Valkey metadata command.");
  }
  if (valkeyActive) {
    throw new BadDataException(
      "A Valkey query is already running. Retry shortly.",
    );
  }

  valkeyActive = true;
  let client: Redis | null = null;
  try {
    client = new Redis(url, {
      lazyConnect: true,
      enableOfflineQueue: false,
      enableReadyCheck: false,
      maxRetriesPerRequest: 0,
      retryStrategy: (): null => {
        return null;
      },
      connectTimeout: 2500,
      commandTimeout: STATEMENT_TIMEOUT,
    });
    await client.connect();
    const result: unknown = await client.call(name, ...(args as Array<string>));
    const rows: Array<Array<unknown>> =
      name === "INFO" && typeof result === "string"
        ? result
            .split("\r\n")
            .filter((line: string): boolean => {
              return Boolean(line) && !line.startsWith("#");
            })
            .map((line: string): Array<string> => {
              const colon: number = line.indexOf(":");
              return [line.slice(0, colon), line.slice(colon + 1)];
            })
        : [[name, result]];
    return boundedResult(["Metric", "Value"], rows);
  } catch {
    throw new BadDataException("Valkey could not complete the metadata query.");
  } finally {
    client?.disconnect();
    valkeyActive = false;
  }
}
