/*
 * WHAT THE COMMUNITY OPERATIONS API ANSWERS, READ BY THE ADMIN DASHBOARD.
 *
 * Admin Dashboard > OneUptime Health > Operations (Live Checks and
 * Diagnostic Queries) is the self-hosted Community installation's own view
 * of how its services are doing. It is written for this fork, from nothing
 * in ee/, and reads two routes of the App API:
 *
 *   GET  /community-operations/health
 *     { generatedAt, checks: [{ id, label, status, durationMs, details }],
 *       queries: [{ id, label, description }] }
 *
 *   POST /community-operations/query  { id }
 *     { id, columns: string[], rows: Array<Array<string | number | boolean
 *       | null>>, truncated }
 *
 * The page can only send the id of a diagnostic the server listed: it never
 * sends a statement of its own. An answer of another shape is not guessed
 * at - the parsers below return null and the page says the answer was not
 * understood, so a server and an Admin Dashboard on different versions show
 * a clear error instead of a half-drawn page.
 *
 * React-free and window-free, so its tests read it without a browser.
 */

export const COMMUNITY_OPERATIONS_HEALTH_ROUTE: string =
  "/community-operations/health";

export const COMMUNITY_OPERATIONS_QUERY_ROUTE: string =
  "/community-operations/query";

export type CommunityCheckStatus = "healthy" | "degraded" | "unavailable";

export const COMMUNITY_CHECK_STATUSES: ReadonlyArray<CommunityCheckStatus> = [
  "healthy",
  "degraded",
  "unavailable",
];

export interface CommunityCheck {
  id: string;
  label: string;
  status: CommunityCheckStatus;
  durationMs: number;
  details: string;
}

export interface CommunityDiagnosticQuery {
  id: string;
  label: string;
  description: string;
}

export interface CommunityOperationsHealth {
  generatedAt: string;
  checks: Array<CommunityCheck>;
  queries: Array<CommunityDiagnosticQuery>;
}

export type CommunityQueryCell = string | number | boolean | null;

/*
 * A table the server answered: a curated diagnostic's result, the audit
 * history, or a read-only statement's result. Drawn and exported alike.
 */
export interface CommunityTableResult {
  columns: Array<string>;
  rows: Array<Array<CommunityQueryCell>>;
  truncated: boolean;
}

export interface CommunityQueryResult extends CommunityTableResult {
  id: string;
}

export interface CommunityCheckCounts {
  healthy: number;
  degraded: number;
  unavailable: number;
}

type Unknown = Record<string, unknown>;

const isObject: (value: unknown) => value is Unknown = (
  value: unknown,
): value is Unknown => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};

const isString: (value: unknown) => value is string = (
  value: unknown,
): value is string => {
  return typeof value === "string";
};

const isStatus: (value: unknown) => value is CommunityCheckStatus = (
  value: unknown,
): value is CommunityCheckStatus => {
  return (
    isString(value) &&
    (COMMUNITY_CHECK_STATUSES as ReadonlyArray<string>).includes(value)
  );
};

const isCell: (value: unknown) => value is CommunityQueryCell = (
  value: unknown,
): value is CommunityQueryCell => {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
};

const parseCheck: (value: unknown) => CommunityCheck | null = (
  value: unknown,
): CommunityCheck | null => {
  if (
    !isObject(value) ||
    !isString(value["id"]) ||
    !isString(value["label"]) ||
    !isStatus(value["status"]) ||
    typeof value["durationMs"] !== "number" ||
    !Number.isFinite(value["durationMs"]) ||
    !isString(value["details"])
  ) {
    return null;
  }

  return {
    id: value["id"],
    label: value["label"],
    status: value["status"],
    durationMs: Math.max(0, value["durationMs"]),
    details: value["details"],
  };
};

const parseQuery: (value: unknown) => CommunityDiagnosticQuery | null = (
  value: unknown,
): CommunityDiagnosticQuery | null => {
  if (
    !isObject(value) ||
    !isString(value["id"]) ||
    !value["id"] ||
    !isString(value["label"]) ||
    !isString(value["description"])
  ) {
    return null;
  }

  return {
    id: value["id"],
    label: value["label"],
    description: value["description"],
  };
};

// Every item parsed, or null when any one is not of the contract's shape.
const parseAll: <T>(
  value: unknown,
  parseOne: (item: unknown) => T | null,
) => Array<T> | null = <T>(
  value: unknown,
  parseOne: (item: unknown) => T | null,
): Array<T> | null => {
  if (!Array.isArray(value)) {
    return null;
  }

  const parsed: Array<T> = [];

  for (const item of value) {
    const one: T | null = parseOne(item);

    if (one === null) {
      return null;
    }

    parsed.push(one);
  }

  return parsed;
};

export const parseCommunityOperationsHealth: (
  value: unknown,
) => CommunityOperationsHealth | null = (
  value: unknown,
): CommunityOperationsHealth | null => {
  if (!isObject(value) || !isString(value["generatedAt"])) {
    return null;
  }

  const checks: Array<CommunityCheck> | null = parseAll(
    value["checks"],
    parseCheck,
  );
  const queries: Array<CommunityDiagnosticQuery> | null = parseAll(
    value["queries"],
    parseQuery,
  );

  if (!checks || !queries) {
    return null;
  }

  return { generatedAt: value["generatedAt"], checks, queries };
};

// A table of the contract's shape, or null.
export const parseCommunityTableResult: (
  value: unknown,
) => CommunityTableResult | null = (
  value: unknown,
): CommunityTableResult | null => {
  if (
    !isObject(value) ||
    typeof value["truncated"] !== "boolean" ||
    !Array.isArray(value["columns"]) ||
    !Array.isArray(value["rows"])
  ) {
    return null;
  }

  const columns: Array<unknown> = value["columns"];

  if (!columns.every(isString)) {
    return null;
  }

  const rows: Array<Array<CommunityQueryCell>> = [];

  for (const row of value["rows"] as Array<unknown>) {
    if (!Array.isArray(row) || !row.every(isCell)) {
      return null;
    }

    rows.push(row as Array<CommunityQueryCell>);
  }

  return {
    columns: columns as Array<string>,
    rows,
    truncated: value["truncated"],
  };
};

export const parseCommunityQueryResult: (
  value: unknown,
) => CommunityQueryResult | null = (
  value: unknown,
): CommunityQueryResult | null => {
  if (!isObject(value) || !isString(value["id"])) {
    return null;
  }

  const table: CommunityTableResult | null = parseCommunityTableResult(value);

  if (!table) {
    return null;
  }

  return { id: value["id"], ...table };
};

export const countCommunityChecks: (
  checks: ReadonlyArray<CommunityCheck>,
) => CommunityCheckCounts = (
  checks: ReadonlyArray<CommunityCheck>,
): CommunityCheckCounts => {
  const counts: CommunityCheckCounts = {
    healthy: 0,
    degraded: 0,
    unavailable: 0,
  };

  for (const check of checks) {
    counts[check.status] += 1;
  }

  return counts;
};

/*
 * The checks in the order an operator reads them: what is down first, then
 * what is degraded, then what is fine - each group in the server's order.
 */
export const sortCommunityChecks: (
  checks: ReadonlyArray<CommunityCheck>,
) => Array<CommunityCheck> = (
  checks: ReadonlyArray<CommunityCheck>,
): Array<CommunityCheck> => {
  const rank: Record<CommunityCheckStatus, number> = {
    unavailable: 0,
    degraded: 1,
    healthy: 2,
  };

  return checks
    .map((check: CommunityCheck, index: number) => {
      return { check, index };
    })
    .sort(
      (
        a: { check: CommunityCheck; index: number },
        b: { check: CommunityCheck; index: number },
      ): number => {
        return rank[a.check.status] - rank[b.check.status] || a.index - b.index;
      },
    )
    .map((entry: { check: CommunityCheck; index: number }): CommunityCheck => {
      return entry.check;
    });
};

/*
 * A cell as text, for the table and the CSV: null is no text (the table
 * draws its quiet dash for it), a boolean and a number as JavaScript writes
 * them, so the export reads exactly what the server answered.
 */
export const communityCellText: (cell: CommunityQueryCell) => string = (
  cell: CommunityQueryCell,
): string => {
  if (cell === null) {
    return "";
  }

  return String(cell);
};

/*
 * One CSV field. A field with a comma, quote or line break is quoted, and a
 * text that a spreadsheet would run as a formula (=, +, -, @, tab, carriage
 * return) is prefixed with an apostrophe so opening the export never runs
 * what a row held. Numbers are written as they are, a negative one too.
 */
const CSV_FORMULA_START: RegExp = /^[=+\-@\t\r]/;
const CSV_NEEDS_QUOTES: RegExp = /[",\r\n]/;

const csvField: (cell: CommunityQueryCell) => string = (
  cell: CommunityQueryCell,
): string => {
  let text: string = communityCellText(cell);

  if (typeof cell === "string" && CSV_FORMULA_START.test(text)) {
    text = `'${text}`;
  }

  if (CSV_NEEDS_QUOTES.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }

  return text;
};

export const buildCommunityQueryCsv: (
  result: CommunityTableResult,
) => string = (result: CommunityTableResult): string => {
  const lines: Array<string> = [
    result.columns.map(csvField).join(","),
    ...result.rows.map((row: Array<CommunityQueryCell>): string => {
      return row.map(csvField).join(",");
    }),
  ];

  return `${lines.join("\r\n")}\r\n`;
};

// The export's file name: the diagnostic's id and when it ran, file-safe.
export const communityQueryCsvFileName: (id: string, at: Date) => string = (
  id: string,
  at: Date,
): string => {
  const safeId: string =
    id
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "diagnostic";
  const stamp: string = at.toISOString().replace(/[:.]/g, "-").slice(0, 19);

  return `${safeId}-${stamp}.csv`;
};
