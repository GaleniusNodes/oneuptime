import "@testing-library/jest-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "@jest/globals";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import React, { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";

/*
 * ONEUPTIME HEALTH > GOVERNANCE, AND DIAGNOSTIC QUERIES' READ-ONLY QUERY, ON
 * A SELF-HOSTED COMMUNITY INSTALLATION.
 *
 * Audit History reads GET /community-operations/audit with the filters the
 * admin set; Team Compliance reads one team's members; Role Policies says
 * what applying does, asks once more, and POSTs an empty body; the
 * read-only query sends one SELECT or one Valkey metadata command. Each
 * checks what it sends first, says a feature the installation has not
 * turned on calmly, keeps an answer of another shape off the page, and on
 * an Enterprise or Cloud server shows where to look instead - without a
 * request.
 */

let billingEnabledForTest: boolean = false;
let enterpriseEditionForTest: boolean = false;

jest.mock("../../../UI/Config", () => {
  const actual: Record<string, unknown> = jest.requireActual(
    "../../../UI/Config",
  ) as Record<string, unknown>;

  const mocked: Record<string, unknown> = { ...actual };

  Object.defineProperty(mocked, "BILLING_ENABLED", {
    get: (): boolean => {
      return billingEnabledForTest;
    },
  });

  Object.defineProperty(mocked, "IS_ENTERPRISE_EDITION", {
    get: (): boolean => {
      return enterpriseEditionForTest;
    },
  });

  return mocked;
});

jest.mock("@oneuptime/ee-admin-dashboard", () => {
  return { __esModule: true, default: {} };
});

jest.mock("../../../UI/Components/Page/Page", () => {
  const react: typeof import("react") = jest.requireActual(
    "react",
  ) as typeof import("react");

  return {
    __esModule: true,
    default: (props: {
      title: string;
      children: ReactElement | Array<ReactElement>;
    }): ReactElement => {
      return react.createElement(
        "main",
        { "data-testid": "page", "data-title": props.title },
        props.children,
      );
    },
  };
});

/*
 * react-select loads as a desktop browser loads it, so a keyboard pick
 * keeps the focus (AdminResolvedRecordRetentionLimits does the same).
 */
jest.mock("react-select", () => {
  const createEvent: Document["createEvent"] = document.createEvent;

  document.createEvent = ((type: string): Event => {
    if (type === "TouchEvent") {
      throw new Error("No touch screen here.");
    }

    return createEvent.call(document, type);
  }) as Document["createEvent"];

  try {
    return jest.requireActual("react-select");
  } finally {
    document.createEvent = createEvent;
  }
});

const mockGet: jest.Mock<(...args: Array<unknown>) => Promise<unknown>> =
  jest.fn<(...args: Array<unknown>) => Promise<unknown>>();
const mockPost: jest.Mock<(...args: Array<unknown>) => Promise<unknown>> =
  jest.fn<(...args: Array<unknown>) => Promise<unknown>>();

jest.mock("../../../UI/Utils/API/API", () => {
  return {
    __esModule: true,
    default: {
      get: (...args: Array<unknown>): Promise<unknown> => {
        return mockGet(...args);
      },
      post: (...args: Array<unknown>): Promise<unknown> => {
        return mockPost(...args);
      },
      getFriendlyMessage: (err: unknown): string => {
        const data: { message?: string } | undefined = (
          err as { data?: { message?: string } }
        ).data;

        return (
          data?.message || (err as { message?: string }).message || String(err)
        );
      },
    },
  };
});

import HealthAuditHistory from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/AuditHistory";
import HealthTeamCompliance from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/TeamCompliance";
import HealthRolePolicies from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/RolePolicies";
import HealthDiagnosticQueries from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/DiagnosticQueries";
import {
  COMMUNITY_AUDIT_MAX_RANGE_IN_MS,
  COMMUNITY_AUDIT_ROUTE,
  COMMUNITY_DATABASE_QUERY_ROUTE,
  CommunityAuditFilterCheck,
  CommunityAuditFilterInput,
  CommunityComplianceMember,
  CommunityDatabaseQueryCheck,
  CommunityDatabaseQueryInput,
  EMPTY_COMMUNITY_AUDIT_FILTER,
  checkCommunityAuditFilter,
  checkCommunityDatabaseQuery,
  communityRolePolicyApplyRoute,
  communityTeamComplianceRoute,
  isSingleSelect,
  mergeComplianceMembers,
  parseCommunityRolePolicyResult,
  parseCommunityTeamCompliance,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityGovernanceAnswer";
import {
  AUDIT_RESULT_TEST_ID,
  COMMUNITY_AUDIT_PROBLEM_TEXT,
  COMMUNITY_COMPLIANCE_REASON_TEXT,
  COMMUNITY_DATABASE_QUERY_PROBLEM_TEXT,
  CommunityGovernanceCopy,
  DATABASE_QUERY_RESULT_TEST_ID,
  ROLE_POLICY_RESULT_TEST_ID,
  TEAM_COMPLIANCE_RESULT_TEST_ID,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityGovernanceCopy";
import {
  CommunityOperationsCopy,
  OPERATIONS_UNAVAILABLE_TEST_ID,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityOperationsCopy";
import {
  buildCommunityQueryCsv,
  parseCommunityTableResult,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityOperationsAnswer";
import HTTPErrorResponse from "../../../Types/API/HTTPErrorResponse";
import HTTPResponse from "../../../Types/API/HTTPResponse";
import URL from "../../../Types/API/URL";
import { JSONObject } from "../../../Types/JSON";

const TEAM_ID: string = "0193c0de-1111-4aaa-8bbb-000000000001";
const PROJECT_ID: string = "0193c0de-2222-4aaa-8bbb-000000000002";
const USER_A: string = "0193c0de-3333-4aaa-8bbb-00000000000a";
const USER_B: string = "0193c0de-3333-4aaa-8bbb-00000000000b";
const USER_C: string = "0193c0de-3333-4aaa-8bbb-00000000000c";

const AUDIT_ANSWER: JSONObject = {
  columns: ["Time", "Project ID", "Action"],
  rows: [
    ["2026-12-06T10:00:00.000Z", PROJECT_ID, "Create"],
    ["2026-12-06T09:00:00.000Z", null, "=HYPERLINK(1)"],
  ],
  truncated: true,
};

const COMPLIANCE_PAGE_ONE: JSONObject = {
  teamId: TEAM_ID,
  teamName: "Platform On-Call",
  evaluatedAt: "2026-12-06T10:00:00.000Z",
  nextOffset: 100,
  members: [
    { userId: USER_A, name: "Ada", isCompliant: true, failures: [] },
    {
      userId: USER_B,
      name: "Brook",
      isCompliant: false,
      failures: [
        {
          rule: "HasIncidentOnCallRules",
          reason: "missingPagingRule",
          severityId: "sev-critical",
          channel: "Call",
        },
        { rule: "HasNotificationSMSMethod", reason: "somethingNew" },
      ],
    },
  ],
};

const COMPLIANCE_PAGE_TWO: JSONObject = {
  teamId: TEAM_ID,
  teamName: "Platform On-Call",
  nextOffset: null,
  members: [{ userId: USER_C, name: "", isCompliant: true, failures: [] }],
};

const ok: (data: JSONObject) => HTTPResponse<JSONObject> = (
  data: JSONObject,
): HTTPResponse<JSONObject> => {
  return new HTTPResponse<JSONObject>(200, data, {});
};

const refused: (status: number, message: string) => HTTPErrorResponse = (
  status: number,
  message: string,
): HTTPErrorResponse => {
  return new HTTPErrorResponse(status, { message }, {});
};

interface CallOptions {
  url: URL;
  data?: JSONObject;
  params?: Record<string, string>;
}

const optionsOf: (call: Array<unknown> | undefined) => CallOptions = (
  call: Array<unknown> | undefined,
): CallOptions => {
  return call?.[0] as CallOptions;
};

const pathOf: (call: Array<unknown> | undefined) => string = (
  call: Array<unknown> | undefined,
): string => {
  return new globalThis.URL(optionsOf(call).url.toString()).pathname;
};

async function flush(): Promise<void> {
  await act(async () => {
    for (let i: number = 0; i < 8; i++) {
      await Promise.resolve();
    }
  });
}

async function renderPage(element: ReactElement): Promise<void> {
  render(<MemoryRouter>{element}</MemoryRouter>);
  await flush();
}

function typeInto(testId: string, value: string): void {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

// A picker is found by its input's id, which its label names (inputId).
async function pick(inputId: string, optionText: string): Promise<void> {
  const control: HTMLElement | null = document.getElementById(inputId);

  if (!control) {
    throw new Error(`No picker ${inputId}`);
  }

  await act(async () => {
    fireEvent.focus(control);
    fireEvent.keyDown(control, { key: "ArrowDown", keyCode: 40 });
  });

  const option: HTMLElement | undefined = (
    await screen.findAllByRole("option")
  ).find((candidate: HTMLElement): boolean => {
    return (candidate.textContent || "").trim() === optionText;
  });

  if (!option) {
    throw new Error(`No option ${optionText}`);
  }

  await act(async () => {
    fireEvent.click(option);
  });
  await flush();
}

beforeEach(() => {
  billingEnabledForTest = false;
  enterpriseEditionForTest = false;
  mockGet.mockReset();
  mockPost.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("checking the audit filter", () => {
  const NOW: Date = new Date("2026-12-06T12:00:00.000Z");

  const withFilter: (
    change: Partial<CommunityAuditFilterInput>,
  ) => CommunityAuditFilterCheck = (
    change: Partial<CommunityAuditFilterInput>,
  ): CommunityAuditFilterCheck => {
    return checkCommunityAuditFilter(
      { ...EMPTY_COMMUNITY_AUDIT_FILTER, ...change },
      NOW,
    );
  };

  test("the default is the last 24 hours, ending now, and nothing else", () => {
    expect(withFilter({}).params).toEqual({
      start: "2026-12-05T12:00:00.000Z",
      end: "2026-12-06T12:00:00.000Z",
    });
  });

  test("a preset of 7 or 31 days ends now", () => {
    expect(withFilter({ range: "7d" }).params?.["start"]).toBe(
      "2026-11-29T12:00:00.000Z",
    );
    expect(withFilter({ range: "31d" }).params?.["start"]).toBe(
      "2026-11-05T12:00:00.000Z",
    );
  });

  test("the IDs, action and limit are sent as typed, IDs in lower case", () => {
    expect(
      withFilter({
        projectId: PROJECT_ID.toUpperCase(),
        userId: ` ${USER_A} `,
        resourceId: USER_B,
        action: " Delete ",
        limit: "1000",
      }).params,
    ).toEqual({
      start: "2026-12-05T12:00:00.000Z",
      end: "2026-12-06T12:00:00.000Z",
      projectId: PROJECT_ID,
      userId: USER_A,
      resourceId: USER_B,
      action: "Delete",
      limit: "1000",
    });
  });

  test.each([
    ["projectId", { projectId: "not-a-uuid" }, "uuidInvalid"],
    ["userId", { userId: "1234" }, "uuidInvalid"],
    ["action", { action: "x".repeat(65) }, "actionTooLong"],
    ["limit", { limit: "0" }, "limitInvalid"],
    ["limit", { limit: "1001" }, "limitInvalid"],
    ["limit", { limit: "12.5" }, "limitInvalid"],
    ["limit", { limit: "ten" }, "limitInvalid"],
  ])(
    "%s is refused beside its field: %j",
    (
      field: string,
      change: Partial<CommunityAuditFilterInput>,
      problem: string,
    ) => {
      const check: CommunityAuditFilterCheck = withFilter(change);

      expect(check.params).toBeNull();
      expect(check.problems).toEqual({ [field]: problem });
    },
  );

  test("a custom range needs both times, in order, and at most 31 days", () => {
    expect(withFilter({ range: "custom" }).problems).toEqual({
      start: "dateMissing",
      end: "dateMissing",
    });
    expect(
      withFilter({
        range: "custom",
        start: "2026-12-06T10:00",
        end: "2026-12-06T09:00",
      }).problems,
    ).toEqual({ end: "endBeforeStart" });
    expect(
      withFilter({
        range: "custom",
        start: "2026-10-01T00:00",
        end: "2026-12-01T00:00",
      }).problems,
    ).toEqual({ end: "rangeTooLong" });
    expect(
      withFilter({
        range: "custom",
        start: "yesterday",
        end: "2026-12-01T00:00",
      }).problems,
    ).toEqual({ start: "dateInvalid" });

    const custom: CommunityAuditFilterCheck = withFilter({
      range: "custom",
      start: "2026-12-01T00:00",
      end: "2026-12-02T00:00",
    });
    expect(custom.problems).toEqual({});
    expect(
      new Date(custom.params!["end"]!).getTime() -
        new Date(custom.params!["start"]!).getTime(),
    ).toBe(24 * 60 * 60 * 1000);
    expect(COMMUNITY_AUDIT_MAX_RANGE_IN_MS).toBe(31 * 24 * 60 * 60 * 1000);
  });
});

describe("checking the read-only query", () => {
  const query: (
    change: Partial<CommunityDatabaseQueryInput>,
  ) => CommunityDatabaseQueryCheck = (
    change: Partial<CommunityDatabaseQueryInput>,
  ): CommunityDatabaseQueryCheck => {
    return checkCommunityDatabaseQuery({
      engine: "postgres",
      statement: "",
      valkeyCommand: "PING",
      valkeyKey: "",
      ...change,
    });
  };

  test("one SELECT, with or without its last semicolon, is sent trimmed", () => {
    expect(query({ statement: "  select 1;\n" })).toEqual({
      body: { engine: "postgres", statement: "select 1;" },
      problem: null,
    });
    expect(
      query({ engine: "clickhouse", statement: "SELECT count() FROM Log" })
        .body,
    ).toEqual({ engine: "clickhouse", statement: "SELECT count() FROM Log" });
  });

  test.each([
    ["", "statementMissing"],
    ["   ", "statementMissing"],
    ["DELETE FROM users", "statementNotSelect"],
    ["WITH x AS (SELECT 1) SELECT * FROM x", "statementNotSelect"],
    ["SELECT 1; DROP TABLE users", "statementNotSelect"],
    ["SELECT 1;;", "statementNotSelect"],
    [`SELECT '${"x".repeat(16400)}'`, "statementTooLong"],
  ])("%j is refused: %s", (statement: string, problem: string) => {
    expect(query({ statement })).toEqual({ body: null, problem });
  });

  test("isSingleSelect reads as the server's check does", () => {
    expect(isSingleSelect("select\n*\nfrom x")).toBe(true);
    expect(isSingleSelect("selection")).toBe(false);
    expect(isSingleSelect("SELECT 1\u0000")).toBe(false);
  });

  test("a Valkey server command sends its name alone", () => {
    for (const command of ["PING", "DBSIZE", "INFO"]) {
      expect(
        query({ engine: "valkey", valkeyCommand: command, valkeyKey: "kept" })
          .body,
      ).toEqual({ engine: "valkey", command: [command] });
    }
  });

  test("a Valkey key command sends one key, exactly as typed", () => {
    expect(
      query({
        engine: "valkey",
        valkeyCommand: "ttl",
        valkeyKey: " session:abc def ",
      }).body,
    ).toEqual({ engine: "valkey", command: ["TTL", " session:abc def "] });
    expect(
      query({ engine: "valkey", valkeyCommand: "TYPE", valkeyKey: "" }),
    ).toEqual({ body: null, problem: "keyMissing" });
    expect(
      query({
        engine: "valkey",
        valkeyCommand: "STRLEN",
        valkeyKey: "k".repeat(513),
      }),
    ).toEqual({ body: null, problem: "keyTooLong" });
  });

  test("a command the server does not run is not sent", () => {
    for (const command of ["KEYS", "GET", "FLUSHALL", ""]) {
      expect(query({ engine: "valkey", valkeyCommand: command })).toEqual({
        body: null,
        problem: "commandMissing",
      });
    }
  });
});

describe("reading the answers", () => {
  test("a team's compliance of the contract's shape is read as it is", () => {
    const parsed: ReturnType<typeof parseCommunityTeamCompliance> =
      parseCommunityTeamCompliance(COMPLIANCE_PAGE_ONE);

    expect(parsed?.teamName).toBe("Platform On-Call");
    expect(parsed?.nextOffset).toBe(100);
    expect(parsed?.members[1]?.failures[0]).toEqual({
      rule: "HasIncidentOnCallRules",
      reason: "missingPagingRule",
      severityId: "sev-critical",
      channel: "Call",
    });
    expect(parseCommunityTeamCompliance(COMPLIANCE_PAGE_TWO)?.nextOffset).toBe(
      null,
    );
  });

  test.each([
    ["no members", { ...COMPLIANCE_PAGE_ONE, members: undefined }],
    ["a negative next offset", { ...COMPLIANCE_PAGE_ONE, nextOffset: -1 }],
    [
      "a member with no isCompliant",
      { ...COMPLIANCE_PAGE_ONE, members: [{ userId: USER_A, failures: [] }] },
    ],
    [
      "a failure with no reason",
      {
        ...COMPLIANCE_PAGE_ONE,
        members: [
          {
            userId: USER_A,
            name: "A",
            isCompliant: false,
            failures: [{ rule: "x" }],
          },
        ],
      },
    ],
  ])(
    "a team's compliance with %s is not read",
    (_case: string, value: unknown) => {
      expect(parseCommunityTeamCompliance(value)).toBeNull();
    },
  );

  test("a member the next page names again is shown once, as it was last read", () => {
    const earlier: Array<CommunityComplianceMember> = [
      { userId: USER_A, name: "Ada", isCompliant: false, failures: [] },
      { userId: USER_B, name: "Brook", isCompliant: true, failures: [] },
    ];
    const later: Array<CommunityComplianceMember> = [
      { userId: USER_A, name: "Ada", isCompliant: true, failures: [] },
      { userId: USER_C, name: "Cy", isCompliant: true, failures: [] },
    ];

    expect(
      mergeComplianceMembers(earlier, later).map(
        (member: CommunityComplianceMember) => {
          return [member.userId, member.isCompliant];
        },
      ),
    ).toEqual([
      [USER_B, true],
      [USER_A, true],
      [USER_C, true],
    ]);
  });

  test("a role policy's result reads its three counts, whole and not negative", () => {
    expect(
      parseCommunityRolePolicyResult({
        projectId: PROJECT_ID,
        created: 2,
        removed: 1,
        unchanged: 5,
      }),
    ).toEqual({ projectId: PROJECT_ID, created: 2, removed: 1, unchanged: 5 });
    expect(
      parseCommunityRolePolicyResult({
        projectId: PROJECT_ID,
        created: -1,
        removed: 0,
        unchanged: 0,
      }),
    ).toBeNull();
    expect(
      parseCommunityRolePolicyResult({ projectId: PROJECT_ID, created: 1 }),
    ).toBeNull();
  });

  test("an audit table's export keeps a formula from running", () => {
    const table: ReturnType<typeof parseCommunityTableResult> =
      parseCommunityTableResult(AUDIT_ANSWER);

    expect(table).not.toBeNull();
    expect(buildCommunityQueryCsv(table!)).toContain(",'=HYPERLINK(1)");
    expect(parseCommunityTableResult({ columns: [], rows: [] })).toBeNull();
  });
});

describe("Audit History", () => {
  test("reads the last day as it opens, and draws the table with its warning", async () => {
    mockGet.mockResolvedValue(ok(AUDIT_ANSWER));

    await renderPage(<HealthAuditHistory />);

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(pathOf(mockGet.mock.calls[0])).toBe(`/api${COMMUNITY_AUDIT_ROUTE}`);
    const params: Record<string, string> = optionsOf(
      mockGet.mock.calls[0],
    ).params!;
    expect(Object.keys(params).sort()).toEqual(["end", "start"]);
    expect(
      new Date(params["end"]!).getTime() - new Date(params["start"]!).getTime(),
    ).toBe(24 * 60 * 60 * 1000);

    const result: HTMLElement = screen.getByTestId(AUDIT_RESULT_TEST_ID);
    expect(within(result).getAllByRole("row")).toHaveLength(3);
    expect(result).toHaveTextContent("Create");
    expect(result).toHaveTextContent(CommunityGovernanceCopy.auditTruncated);
    expect(
      screen.getByRole("button", { name: CommunityOperationsCopy.downloadCsv }),
    ).toBeInTheDocument();
  });

  test("a filter that is wrong says so beside its field, opens its fold, and asks nothing", async () => {
    mockGet.mockResolvedValue(ok(AUDIT_ANSWER));
    await renderPage(<HealthAuditHistory />);
    mockGet.mockClear();

    const moreFields: HTMLElement = screen.getByTestId(
      "community-audit-more-fields",
    );
    fireEvent.click(within(moreFields).getAllByRole("button")[0]!);
    typeInto("community-audit-projectId", "not-an-id");
    // Folded again before searching: the problem opens it.
    fireEvent.click(within(moreFields).getAllByRole("button")[0]!);

    fireEvent.click(screen.getByTestId("community-audit-search"));
    await flush();

    expect(mockGet).not.toHaveBeenCalled();
    expect(screen.getByTestId("community-audit-projectId")).toBeVisible();
    expect(
      screen.getByText(COMMUNITY_AUDIT_PROBLEM_TEXT.uuidInvalid),
    ).toBeInTheDocument();
  });

  test("a narrowed search sends the filters the admin set", async () => {
    mockGet.mockResolvedValue(ok(AUDIT_ANSWER));
    await renderPage(<HealthAuditHistory />);
    mockGet.mockClear();

    typeInto("community-audit-action", "Delete");
    fireEvent.click(screen.getByTestId("community-audit-search"));
    await flush();

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(optionsOf(mockGet.mock.calls[0]).params).toMatchObject({
      action: "Delete",
    });
  });

  test("a custom range asks for its two times before it searches", async () => {
    mockGet.mockResolvedValue(ok(AUDIT_ANSWER));
    await renderPage(<HealthAuditHistory />);
    mockGet.mockClear();

    await pick("community-audit-range", "Custom range");
    fireEvent.click(screen.getByTestId("community-audit-search"));
    await flush();

    expect(mockGet).not.toHaveBeenCalled();
    expect(
      screen.getAllByText(COMMUNITY_AUDIT_PROBLEM_TEXT.dateMissing),
    ).toHaveLength(2);
  });

  test("audit history the installation has not turned on is said calmly", async () => {
    mockGet.mockRejectedValue(
      refused(404, "Community audit history is disabled."),
    );

    await renderPage(<HealthAuditHistory />);

    const result: HTMLElement = screen.getByTestId(AUDIT_RESULT_TEST_ID);
    expect(result).toHaveTextContent(CommunityGovernanceCopy.nothingToShow);
    expect(result).toHaveTextContent("Community audit history is disabled.");
    expect(result).not.toHaveTextContent(
      CommunityGovernanceCopy.auditNotLoaded,
    );
  });

  test("an answer of another shape is not drawn", async () => {
    mockGet.mockResolvedValue(ok({ rows: "nope" }));

    await renderPage(<HealthAuditHistory />);

    expect(screen.getByTestId(AUDIT_RESULT_TEST_ID)).toHaveTextContent(
      CommunityOperationsCopy.notUnderstood,
    );
  });
});

describe("Team Compliance", () => {
  test("a team ID that is no ID is said beside the field, and nothing is asked", async () => {
    await renderPage(<HealthTeamCompliance />);

    typeInto("community-compliance-team-id", "platform");
    fireEvent.click(screen.getByTestId("community-compliance-check"));
    await flush();

    expect(mockGet).not.toHaveBeenCalled();
    expect(
      screen.getByText(CommunityGovernanceCopy.invalidId),
    ).toBeInTheDocument();
  });

  test("checks a team, members who need attention first, and loads the next page", async () => {
    mockGet
      .mockResolvedValueOnce(ok(COMPLIANCE_PAGE_ONE))
      .mockResolvedValueOnce(ok(COMPLIANCE_PAGE_TWO));

    await renderPage(<HealthTeamCompliance />);
    typeInto("community-compliance-team-id", TEAM_ID.toUpperCase());
    fireEvent.click(screen.getByTestId("community-compliance-check"));
    await flush();

    expect(pathOf(mockGet.mock.calls[0])).toBe(
      `/api${communityTeamComplianceRoute(TEAM_ID)}`,
    );
    expect(optionsOf(mockGet.mock.calls[0]).params).toEqual({ offset: "0" });

    const result: HTMLElement = screen.getByTestId(
      TEAM_COMPLIANCE_RESULT_TEST_ID,
    );
    const rows: Array<HTMLElement> = within(result).getAllByRole("listitem");
    const memberRows: Array<HTMLElement> = rows.filter((row: HTMLElement) => {
      return (row.getAttribute("data-testid") || "").startsWith(
        "community-compliance-member-",
      );
    });
    expect(
      memberRows.map((row: HTMLElement) => {
        return row.getAttribute("data-testid");
      }),
    ).toEqual([
      `community-compliance-member-${USER_B}`,
      `community-compliance-member-${USER_A}`,
    ]);

    const brook: HTMLElement = screen.getByTestId(
      `community-compliance-member-${USER_B}`,
    );
    expect(brook).toHaveTextContent(
      COMMUNITY_COMPLIANCE_REASON_TEXT.missingPagingRule,
    );
    expect(brook).toHaveTextContent("HasIncidentOnCallRules");
    expect(brook).toHaveTextContent("Call");
    expect(brook).toHaveTextContent("sev-critical");
    // A reason this build does not know is shown as the server wrote it.
    expect(brook).toHaveTextContent("somethingNew");
    expect(brook).toHaveTextContent(CommunityGovernanceCopy.notCompliant);
    expect(screen.getByText("Platform On-Call")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("community-compliance-load-more"));
    await flush();

    expect(optionsOf(mockGet.mock.calls[1]).params).toEqual({
      offset: "100",
    });
    // The member with no name is shown by their ID.
    expect(
      screen.getByTestId(`community-compliance-member-${USER_C}`),
    ).toHaveTextContent(USER_C);
    expect(
      screen.queryByTestId("community-compliance-load-more"),
    ).not.toBeInTheDocument();
  });

  test("a team with no policy is said calmly, with the server's words", async () => {
    mockGet.mockRejectedValue(
      refused(404, "There is no policy for this team."),
    );

    await renderPage(<HealthTeamCompliance />);
    typeInto("community-compliance-team-id", TEAM_ID);
    fireEvent.click(screen.getByTestId("community-compliance-check"));
    await flush();

    const result: HTMLElement = screen.getByTestId(
      TEAM_COMPLIANCE_RESULT_TEST_ID,
    );
    expect(result).toHaveTextContent(CommunityGovernanceCopy.nothingToShow);
    expect(result).toHaveTextContent("There is no policy for this team.");
    expect(result).not.toHaveTextContent(
      CommunityGovernanceCopy.complianceNotLoaded,
    );
  });
});

describe("Role Policies", () => {
  test("says what applying does before anything is pressed", async () => {
    await renderPage(<HealthRolePolicies />);

    expect(
      screen.getByText(CommunityGovernanceCopy.rolesExplanation),
    ).toBeInTheDocument();
  });

  test("asks once more, then POSTs an empty body and shows the counts", async () => {
    mockPost.mockResolvedValue(
      ok({ projectId: PROJECT_ID, created: 2, removed: 1, unchanged: 7 }),
    );

    await renderPage(<HealthRolePolicies />);
    typeInto("community-role-policy-project-id", PROJECT_ID);
    fireEvent.click(screen.getByTestId("community-role-policy-apply"));
    await flush();

    expect(mockPost).not.toHaveBeenCalled();
    const dialog: HTMLElement = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(PROJECT_ID);

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: CommunityGovernanceCopy.applyRolePolicy,
      }),
    );
    await flush();

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(pathOf(mockPost.mock.calls[0])).toBe(
      `/api${communityRolePolicyApplyRoute(PROJECT_ID)}`,
    );
    expect(optionsOf(mockPost.mock.calls[0]).data).toEqual({});
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    const result: HTMLElement = screen.getByTestId(ROLE_POLICY_RESULT_TEST_ID);
    expect(result).toHaveTextContent(CommunityGovernanceCopy.permissionsAdded);
    expect(result).toHaveTextContent("2");
    expect(result).toHaveTextContent("1");
    expect(result).toHaveTextContent("7");
  });

  test("cancelling the dialog changes nothing", async () => {
    await renderPage(<HealthRolePolicies />);
    typeInto("community-role-policy-project-id", PROJECT_ID);
    fireEvent.click(screen.getByTestId("community-role-policy-apply"));
    await flush();

    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Cancel",
      }),
    );
    await flush();

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
  });

  test("a project ID that is no ID opens no dialog", async () => {
    await renderPage(<HealthRolePolicies />);
    typeInto("community-role-policy-project-id", "my-project");
    fireEvent.click(screen.getByTestId("community-role-policy-apply"));
    await flush();

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(
      screen.getByText(CommunityGovernanceCopy.invalidId),
    ).toBeInTheDocument();
  });

  test.each([
    [
      404,
      "There is no role policy for this project.",
      "community-role-policy-off",
    ],
    [
      400,
      "A manual permission conflicts with the role policy.",
      "community-role-policy-error",
    ],
  ])(
    "a %s refusal is said with the server's words",
    async (status: number, message: string, testId: string) => {
      mockPost.mockRejectedValue(refused(status, message));

      await renderPage(<HealthRolePolicies />);
      typeInto("community-role-policy-project-id", PROJECT_ID);
      fireEvent.click(screen.getByTestId("community-role-policy-apply"));
      await flush();
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: CommunityGovernanceCopy.applyRolePolicy,
        }),
      );
      await flush();

      expect(screen.getByTestId(testId)).toHaveTextContent(message);
      expect(
        screen.queryByTestId(ROLE_POLICY_RESULT_TEST_ID),
      ).not.toBeInTheDocument();
    },
  );
});

describe("Diagnostic Queries > Run a read-only query", () => {
  const HEALTH: JSONObject = {
    generatedAt: "2026-12-06T10:00:00.000Z",
    checks: [],
    queries: [{ id: "pg", label: "Postgres connections", description: "" }],
  };

  test("keeps the curated diagnostics first, and runs one SELECT", async () => {
    mockGet.mockResolvedValue(ok(HEALTH));
    mockPost.mockResolvedValue(
      ok({ columns: ["n"], rows: [[1]], truncated: false }),
    );

    await renderPage(<HealthDiagnosticQueries />);

    expect(screen.getAllByRole("radio")).toHaveLength(1);
    typeInto("community-query-statement", "SELECT 1");
    fireEvent.click(screen.getByTestId("community-query-run"));
    await flush();

    expect(pathOf(mockPost.mock.calls[0])).toBe(
      `/api${COMMUNITY_DATABASE_QUERY_ROUTE}`,
    );
    expect(optionsOf(mockPost.mock.calls[0]).data).toEqual({
      engine: "postgres",
      statement: "SELECT 1",
    });
    const result: HTMLElement = screen.getByTestId(
      DATABASE_QUERY_RESULT_TEST_ID,
    );
    expect(within(result).getAllByRole("row")).toHaveLength(2);
  });

  test("a statement that is not one SELECT is said beside the box, and not sent", async () => {
    mockGet.mockResolvedValue(ok(HEALTH));

    await renderPage(<HealthDiagnosticQueries />);
    typeInto("community-query-statement", "DROP TABLE x");
    fireEvent.click(screen.getByTestId("community-query-run"));
    await flush();

    expect(mockPost).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        COMMUNITY_DATABASE_QUERY_PROBLEM_TEXT.statementNotSelect,
      ),
    ).toBeInTheDocument();
  });

  test("Valkey offers its commands, and asks for a key only where one is read", async () => {
    mockGet.mockResolvedValue(ok(HEALTH));
    mockPost.mockResolvedValue(
      ok({ columns: ["ttl"], rows: [[42]], truncated: false }),
    );

    await renderPage(<HealthDiagnosticQueries />);
    await pick("community-query-engine", "Valkey");

    expect(
      screen.queryByTestId("community-query-statement"),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("community-query-key")).not.toBeInTheDocument();

    await pick("community-query-command", "TTL");
    typeInto("community-query-key", "session:1");
    fireEvent.click(screen.getByTestId("community-query-run"));
    await flush();

    expect(optionsOf(mockPost.mock.calls[0]).data).toEqual({
      engine: "valkey",
      command: ["TTL", "session:1"],
    });
  });

  test("a database without its read-only access set up is said calmly", async () => {
    mockGet.mockResolvedValue(ok(HEALTH));
    mockPost.mockRejectedValue(
      refused(404, "Independent PostgreSQL query access is disabled."),
    );

    await renderPage(<HealthDiagnosticQueries />);
    typeInto("community-query-statement", "SELECT 1");
    fireEvent.click(screen.getByTestId("community-query-run"));
    await flush();

    const result: HTMLElement = screen.getByTestId(
      DATABASE_QUERY_RESULT_TEST_ID,
    );
    expect(result).toHaveTextContent(CommunityGovernanceCopy.queryAccessOff);
    expect(result).toHaveTextContent(
      "Independent PostgreSQL query access is disabled.",
    );
  });
});

describe("outside self-hosted Community", () => {
  test.each([
    ["Audit History on the Enterprise Edition", true, false, 0],
    ["Team Compliance on OneUptime Cloud", false, true, 1],
    ["Role Policies on the Enterprise Edition", true, false, 2],
  ])(
    "%s says where to look and asks nothing",
    async (
      _case: string,
      isEnterprise: boolean,
      isBilling: boolean,
      pageIndex: number,
    ) => {
      enterpriseEditionForTest = isEnterprise;
      billingEnabledForTest = isBilling;
      const pages: Array<ReactElement> = [
        <HealthAuditHistory key="audit" />,
        <HealthTeamCompliance key="compliance" />,
        <HealthRolePolicies key="roles" />,
      ];

      await renderPage(pages[pageIndex]!);

      expect(
        screen.getByTestId(OPERATIONS_UNAVAILABLE_TEST_ID),
      ).toHaveTextContent(CommunityGovernanceCopy.unavailableDescription);
      await waitFor(() => {
        expect(mockGet).not.toHaveBeenCalled();
      });
      expect(mockPost).not.toHaveBeenCalled();
    },
  );
});
