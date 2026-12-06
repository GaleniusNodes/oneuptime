/*
 * WHAT THE COMMUNITY GOVERNANCE ROUTES ANSWER, READ BY THE ADMIN DASHBOARD.
 *
 * Admin Dashboard > OneUptime Health > Operations and Governance on a
 * self-hosted Community installation: audit history, team compliance,
 * installation-defined role policies and read-only database queries.
 * Written for this fork, from nothing in ee/. The App API's routes:
 *
 *   GET  /community-operations/audit
 *        ?start&end (ISO 8601) &projectId&userId&resourceId (UUID)
 *        &action &limit (1-1000)
 *     { columns: string[], rows: Cell[][], truncated }
 *
 *   GET  /community-operations/team-compliance/:teamId?offset=0
 *     { teamId, teamName, members: [{ userId, name, isCompliant,
 *       failures: [{ rule, reason, severityId?, channel? }] }],
 *       nextOffset: number | null, evaluatedAt? }
 *
 *   POST /community-operations/roles/:projectId/apply  {}
 *     { projectId, created, removed, unchanged }
 *
 *   POST /community-operations/database-query
 *        { engine: "postgres" | "clickhouse", statement }
 *      | { engine: "valkey", command: string[] }
 *     { columns, rows, truncated }
 *
 * An answer of another shape is not guessed at: the parsers return null
 * and the page says the answer was not understood. What the page sends is
 * checked here first, so a typo is said beside its field instead of
 * coming back as a refusal.
 *
 * React-free and window-free, so its tests read it without a browser.
 */

export const COMMUNITY_AUDIT_ROUTE: string = "/community-operations/audit";

export const COMMUNITY_DATABASE_QUERY_ROUTE: string =
  "/community-operations/database-query";

export const communityTeamComplianceRoute: (teamId: string) => string = (
  teamId: string,
): string => {
  return `/community-operations/team-compliance/${encodeURIComponent(teamId)}`;
};

export const communityRolePolicyApplyRoute: (projectId: string) => string = (
  projectId: string,
): string => {
  return `/community-operations/roles/${encodeURIComponent(projectId)}/apply`;
};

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

const isCount: (value: unknown) => value is number = (
  value: unknown,
): value is number => {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
};

const UUID_PATTERN: RegExp =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isCommunityUuid: (value: string) => boolean = (
  value: string,
): boolean => {
  return UUID_PATTERN.test(value.trim());
};

// ---------------------------------------------------------------- Audit

export type CommunityAuditRange = "24h" | "7d" | "31d" | "custom";

export const COMMUNITY_AUDIT_RANGES: ReadonlyArray<CommunityAuditRange> = [
  "24h",
  "7d",
  "31d",
  "custom",
];

const HOUR_IN_MS: number = 60 * 60 * 1000;
const DAY_IN_MS: number = 24 * HOUR_IN_MS;

export const COMMUNITY_AUDIT_MAX_RANGE_IN_MS: number = 31 * DAY_IN_MS;
export const COMMUNITY_AUDIT_MAX_LIMIT: number = 1000;

const DIGITS_ONLY: RegExp = /^\d+$/;

const RANGE_LENGTH_IN_MS: Record<
  Exclude<CommunityAuditRange, "custom">,
  number
> = {
  "24h": DAY_IN_MS,
  "7d": 7 * DAY_IN_MS,
  "31d": 31 * DAY_IN_MS,
};

export interface CommunityAuditFilterInput {
  range: CommunityAuditRange;
  // A datetime-local value (local time), used when range is "custom".
  start: string;
  end: string;
  projectId: string;
  userId: string;
  resourceId: string;
  action: string;
  // Empty for the server's default.
  limit: string;
}

export type CommunityAuditField =
  | "start"
  | "end"
  | "projectId"
  | "userId"
  | "resourceId"
  | "action"
  | "limit";

export type CommunityAuditProblem =
  | "dateMissing"
  | "dateInvalid"
  | "endBeforeStart"
  | "rangeTooLong"
  | "uuidInvalid"
  | "actionTooLong"
  | "limitInvalid";

export interface CommunityAuditFilterCheck {
  // The query to send, when nothing is wrong.
  params: Record<string, string> | null;
  problems: Partial<Record<CommunityAuditField, CommunityAuditProblem>>;
}

export const EMPTY_COMMUNITY_AUDIT_FILTER: CommunityAuditFilterInput = {
  range: "24h",
  start: "",
  end: "",
  projectId: "",
  userId: "",
  resourceId: "",
  action: "",
  limit: "",
};

const readLocalDate: (value: string) => Date | null = (
  value: string,
): Date | null => {
  if (!value.trim()) {
    return null;
  }

  const parsed: Date = new Date(value);

  return Number.isFinite(parsed.getTime()) ? parsed : null;
};

/*
 * The audit filter as the query the route reads, or what is wrong with it,
 * field by field. A preset range ends now; a custom one is the two times
 * typed, in the admin's own time zone, sent as ISO 8601.
 */
export const checkCommunityAuditFilter: (
  input: CommunityAuditFilterInput,
  now: Date,
) => CommunityAuditFilterCheck = (
  input: CommunityAuditFilterInput,
  now: Date,
): CommunityAuditFilterCheck => {
  const problems: Partial<Record<CommunityAuditField, CommunityAuditProblem>> =
    {};
  const params: Record<string, string> = {};

  let start: Date | null = null;
  let end: Date | null = null;

  if (input.range === "custom") {
    if (!input.start.trim()) {
      problems.start = "dateMissing";
    } else {
      start = readLocalDate(input.start);
      if (!start) {
        problems.start = "dateInvalid";
      }
    }

    if (!input.end.trim()) {
      problems.end = "dateMissing";
    } else {
      end = readLocalDate(input.end);
      if (!end) {
        problems.end = "dateInvalid";
      }
    }

    if (start && end) {
      if (end.getTime() < start.getTime()) {
        problems.end = "endBeforeStart";
      } else if (
        end.getTime() - start.getTime() >
        COMMUNITY_AUDIT_MAX_RANGE_IN_MS
      ) {
        problems.end = "rangeTooLong";
      }
    }
  } else {
    end = now;
    start = new Date(now.getTime() - RANGE_LENGTH_IN_MS[input.range]);
  }

  if (start && end) {
    params["start"] = start.toISOString();
    params["end"] = end.toISOString();
  }

  for (const field of ["projectId", "userId", "resourceId"] as const) {
    const value: string = input[field].trim();

    if (!value) {
      continue;
    }

    if (!isCommunityUuid(value)) {
      problems[field] = "uuidInvalid";
    } else {
      params[field] = value.toLowerCase();
    }
  }

  const action: string = input.action.trim();

  if (action) {
    if (action.length > 64) {
      problems.action = "actionTooLong";
    } else {
      params["action"] = action;
    }
  }

  const limit: string = input.limit.trim();

  if (limit) {
    const parsed: number = Number(limit);

    if (
      !DIGITS_ONLY.test(limit) ||
      !Number.isSafeInteger(parsed) ||
      parsed < 1 ||
      parsed > COMMUNITY_AUDIT_MAX_LIMIT
    ) {
      problems.limit = "limitInvalid";
    } else {
      params["limit"] = String(parsed);
    }
  }

  return {
    params: Object.keys(problems).length === 0 ? params : null,
    problems,
  };
};

// The audit export's file name: when it was read, file-safe.
export const communityAuditCsvFileName: (at: Date) => string = (
  at: Date,
): string => {
  const stamp: string = at.toISOString().replace(/[:.]/g, "-").slice(0, 19);

  return `audit-history-${stamp}.csv`;
};

// ------------------------------------------------------ Team compliance

export type CommunityComplianceReason =
  | "missingVerifiedMethod"
  | "severityUnavailable"
  | "optedOut"
  | "missingPagingRule"
  | "channelUnavailable"
  | "unknownRule";

export const COMMUNITY_COMPLIANCE_REASONS: ReadonlyArray<CommunityComplianceReason> =
  [
    "missingVerifiedMethod",
    "severityUnavailable",
    "optedOut",
    "missingPagingRule",
    "channelUnavailable",
    "unknownRule",
  ];

export interface CommunityComplianceFailure {
  rule: string;
  // One of COMMUNITY_COMPLIANCE_REASONS, or a reason this build does not know.
  reason: string;
  severityId?: string | undefined;
  channel?: string | undefined;
}

export interface CommunityComplianceMember {
  userId: string;
  name: string;
  isCompliant: boolean;
  failures: Array<CommunityComplianceFailure>;
}

export interface CommunityTeamCompliance {
  teamId: string;
  teamName: string;
  members: Array<CommunityComplianceMember>;
  nextOffset: number | null;
  evaluatedAt?: string | undefined;
}

export const isKnownComplianceReason: (
  reason: string,
) => reason is CommunityComplianceReason = (
  reason: string,
): reason is CommunityComplianceReason => {
  return (COMMUNITY_COMPLIANCE_REASONS as ReadonlyArray<string>).includes(
    reason,
  );
};

const parseFailure: (value: unknown) => CommunityComplianceFailure | null = (
  value: unknown,
): CommunityComplianceFailure | null => {
  if (
    !isObject(value) ||
    !isString(value["rule"]) ||
    !isString(value["reason"])
  ) {
    return null;
  }

  const severityId: unknown = value["severityId"];
  const channel: unknown = value["channel"];

  if (
    (severityId !== undefined &&
      severityId !== null &&
      !isString(severityId)) ||
    (channel !== undefined && channel !== null && !isString(channel))
  ) {
    return null;
  }

  return {
    rule: value["rule"],
    reason: value["reason"],
    severityId: isString(severityId) ? severityId : undefined,
    channel: isString(channel) ? channel : undefined,
  };
};

const parseMember: (value: unknown) => CommunityComplianceMember | null = (
  value: unknown,
): CommunityComplianceMember | null => {
  if (
    !isObject(value) ||
    !isString(value["userId"]) ||
    typeof value["isCompliant"] !== "boolean" ||
    !Array.isArray(value["failures"])
  ) {
    return null;
  }

  const name: unknown = value["name"];

  if (name !== undefined && name !== null && !isString(name)) {
    return null;
  }

  const failures: Array<CommunityComplianceFailure> = [];

  for (const item of value["failures"] as Array<unknown>) {
    const failure: CommunityComplianceFailure | null = parseFailure(item);

    if (!failure) {
      return null;
    }

    failures.push(failure);
  }

  return {
    userId: value["userId"],
    name: isString(name) ? name : "",
    isCompliant: value["isCompliant"],
    failures,
  };
};

export const parseCommunityTeamCompliance: (
  value: unknown,
) => CommunityTeamCompliance | null = (
  value: unknown,
): CommunityTeamCompliance | null => {
  if (
    !isObject(value) ||
    !isString(value["teamId"]) ||
    !Array.isArray(value["members"])
  ) {
    return null;
  }

  const teamName: unknown = value["teamName"];
  const nextOffset: unknown = value["nextOffset"];
  const evaluatedAt: unknown = value["evaluatedAt"];

  if (
    (teamName !== undefined && teamName !== null && !isString(teamName)) ||
    (nextOffset !== null && nextOffset !== undefined && !isCount(nextOffset)) ||
    (evaluatedAt !== undefined &&
      evaluatedAt !== null &&
      !isString(evaluatedAt))
  ) {
    return null;
  }

  const members: Array<CommunityComplianceMember> = [];

  for (const item of value["members"] as Array<unknown>) {
    const member: CommunityComplianceMember | null = parseMember(item);

    if (!member) {
      return null;
    }

    members.push(member);
  }

  return {
    teamId: value["teamId"],
    teamName: isString(teamName) ? teamName : "",
    members,
    nextOffset: isCount(nextOffset) ? nextOffset : null,
    evaluatedAt: isString(evaluatedAt) ? evaluatedAt : undefined,
  };
};

/*
 * Two pages of one team's members as one list: a member the newer page
 * names again replaces the earlier entry instead of showing twice.
 */
export const mergeComplianceMembers: (
  earlier: ReadonlyArray<CommunityComplianceMember>,
  later: ReadonlyArray<CommunityComplianceMember>,
) => Array<CommunityComplianceMember> = (
  earlier: ReadonlyArray<CommunityComplianceMember>,
  later: ReadonlyArray<CommunityComplianceMember>,
): Array<CommunityComplianceMember> => {
  const laterIds: Set<string> = new Set(
    later.map((member: CommunityComplianceMember): string => {
      return member.userId;
    }),
  );

  return [
    ...earlier.filter((member: CommunityComplianceMember): boolean => {
      return !laterIds.has(member.userId);
    }),
    ...later,
  ];
};

// ---------------------------------------------------------- Role policy

export interface CommunityRolePolicyResult {
  projectId: string;
  created: number;
  removed: number;
  unchanged: number;
}

export const parseCommunityRolePolicyResult: (
  value: unknown,
) => CommunityRolePolicyResult | null = (
  value: unknown,
): CommunityRolePolicyResult | null => {
  if (
    !isObject(value) ||
    !isString(value["projectId"]) ||
    !isCount(value["created"]) ||
    !isCount(value["removed"]) ||
    !isCount(value["unchanged"])
  ) {
    return null;
  }

  return {
    projectId: value["projectId"],
    created: value["created"],
    removed: value["removed"],
    unchanged: value["unchanged"],
  };
};

// ------------------------------------------------------- Database query

export type CommunityDatabaseEngine = "postgres" | "clickhouse" | "valkey";

export const COMMUNITY_DATABASE_ENGINES: ReadonlyArray<CommunityDatabaseEngine> =
  ["postgres", "clickhouse", "valkey"];

/*
 * The Valkey commands the server runs: three that read the whole server,
 * the rest one key each. Anything else is refused there, so it is not
 * offered here.
 */
export const COMMUNITY_VALKEY_SERVER_COMMANDS: ReadonlyArray<string> = [
  "PING",
  "DBSIZE",
  "INFO",
];

export const COMMUNITY_VALKEY_KEY_COMMANDS: ReadonlyArray<string> = [
  "TYPE",
  "TTL",
  "PTTL",
  "STRLEN",
  "HLEN",
  "LLEN",
  "SCARD",
  "ZCARD",
  "XLEN",
];

export const COMMUNITY_VALKEY_COMMANDS: ReadonlyArray<string> = [
  ...COMMUNITY_VALKEY_SERVER_COMMANDS,
  ...COMMUNITY_VALKEY_KEY_COMMANDS,
];

export const communityValkeyCommandTakesKey: (command: string) => boolean = (
  command: string,
): boolean => {
  return COMMUNITY_VALKEY_KEY_COMMANDS.includes(command);
};

// The longest statement and Valkey key the server takes.
export const COMMUNITY_STATEMENT_MAX_LENGTH: number = 16384;
export const COMMUNITY_VALKEY_KEY_MAX_LENGTH: number = 512;

export interface CommunityDatabaseQueryInput {
  engine: CommunityDatabaseEngine;
  statement: string;
  valkeyCommand: string;
  valkeyKey: string;
}

export type CommunityDatabaseQueryProblem =
  | "statementMissing"
  | "statementTooLong"
  | "statementNotSelect"
  | "commandMissing"
  | "keyMissing"
  | "keyTooLong";

export type CommunityDatabaseQueryBody =
  | { engine: "postgres" | "clickhouse"; statement: string }
  | { engine: "valkey"; command: Array<string> };

export interface CommunityDatabaseQueryCheck {
  body: CommunityDatabaseQueryBody | null;
  problem: CommunityDatabaseQueryProblem | null;
}

const SELECT_START: RegExp = /^select\b/i;

/*
 * One SELECT statement, as the server takes it: it starts with SELECT and
 * holds no semicolon but an optional last one. Checked here so a typo is
 * said beside the box; the server, under its own read-only credentials,
 * still decides.
 */
export const isSingleSelect: (statement: string) => boolean = (
  statement: string,
): boolean => {
  const sql: string = statement.trim().replace(/;$/, "");

  return SELECT_START.test(sql) && !sql.includes(";") && !sql.includes("\0");
};

export const checkCommunityDatabaseQuery: (
  input: CommunityDatabaseQueryInput,
) => CommunityDatabaseQueryCheck = (
  input: CommunityDatabaseQueryInput,
): CommunityDatabaseQueryCheck => {
  if (input.engine === "valkey") {
    const command: string = input.valkeyCommand.trim().toUpperCase();

    if (!COMMUNITY_VALKEY_COMMANDS.includes(command)) {
      return { body: null, problem: "commandMissing" };
    }

    if (!communityValkeyCommandTakesKey(command)) {
      return { body: { engine: "valkey", command: [command] }, problem: null };
    }

    // A key is sent exactly as typed: keys may hold spaces.
    if (!input.valkeyKey) {
      return { body: null, problem: "keyMissing" };
    }

    if (input.valkeyKey.length > COMMUNITY_VALKEY_KEY_MAX_LENGTH) {
      return { body: null, problem: "keyTooLong" };
    }

    return {
      body: { engine: "valkey", command: [command, input.valkeyKey] },
      problem: null,
    };
  }

  const statement: string = input.statement.trim();

  if (!statement) {
    return { body: null, problem: "statementMissing" };
  }

  if (statement.length > COMMUNITY_STATEMENT_MAX_LENGTH) {
    return { body: null, problem: "statementTooLong" };
  }

  if (!isSingleSelect(statement)) {
    return { body: null, problem: "statementNotSelect" };
  }

  return { body: { engine: input.engine, statement }, problem: null };
};

// The query export's file name: the engine and when it ran, file-safe.
export const communityDatabaseQueryCsvFileName: (
  engine: CommunityDatabaseEngine,
  at: Date,
) => string = (engine: CommunityDatabaseEngine, at: Date): string => {
  const stamp: string = at.toISOString().replace(/[:.]/g, "-").slice(0, 19);

  return `${engine}-query-${stamp}.csv`;
};
