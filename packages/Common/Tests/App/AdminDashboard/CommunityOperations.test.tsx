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
 * ONEUPTIME HEALTH > OPERATIONS ON A SELF-HOSTED COMMUNITY INSTALLATION.
 *
 * Live Checks reads GET /community-operations/health and shows what is down
 * first; Diagnostic Queries lists the diagnostics that answer names and runs
 * the one picked with POST /community-operations/query, sending its id and
 * nothing else. Both say so on a failed read, keep an answer of another
 * shape off the page, and on an Enterprise or Cloud server show where to
 * look instead - without a request.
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
        return (err as { message?: string }).message || String(err);
      },
    },
  };
});

import HealthLiveChecks from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/LiveChecks";
import HealthDiagnosticQueries, {
  pickDiagnosticId,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/DiagnosticQueries";
import {
  COMMUNITY_OPERATIONS_HEALTH_ROUTE,
  COMMUNITY_OPERATIONS_QUERY_ROUTE,
  CommunityCheck,
  CommunityQueryResult,
  buildCommunityQueryCsv,
  communityQueryCsvFileName,
  countCommunityChecks,
  parseCommunityOperationsHealth,
  parseCommunityQueryResult,
  sortCommunityChecks,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityOperationsAnswer";
import {
  CommunityOperationsCopy,
  DIAGNOSTIC_RESULT_TEST_ID,
  LIVE_CHECKS_SUMMARY_TEST_ID,
  OPERATIONS_UNAVAILABLE_TEST_ID,
} from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityOperationsCopy";
import { isCommunityOperationsAvailable } from "../../../../App/FeatureSet/AdminDashboard/src/Pages/Health/CommunityOperationsAvailability";
import HTTPErrorResponse from "../../../Types/API/HTTPErrorResponse";
import HTTPResponse from "../../../Types/API/HTTPResponse";
import URL from "../../../Types/API/URL";
import { JSONObject } from "../../../Types/JSON";

const HEALTH_ANSWER: JSONObject = {
  generatedAt: "2026-12-06T10:00:00.000Z",
  checks: [
    {
      id: "postgres",
      label: "PostgreSQL",
      status: "healthy",
      durationMs: 12.4,
      details: "Accepting connections",
    },
    {
      id: "clickhouse",
      label: "ClickHouse",
      status: "degraded",
      durationMs: 420,
      details: "Disk 91% full",
    },
    {
      id: "redis",
      label: "Valkey",
      status: "unavailable",
      durationMs: 5000,
      details: "Connection refused",
    },
  ],
  queries: [
    {
      id: "pg-connections",
      label: "Postgres connections",
      description: "Open connections by state.",
    },
    {
      id: "ch-parts",
      label: "ClickHouse parts",
      description: "Active parts per table.",
    },
  ],
};

const QUERY_ANSWER: JSONObject = {
  id: "ch-parts",
  columns: ["table", "parts", "active"],
  rows: [
    ["Log", 12, true],
    ["Span", 3, null],
  ],
  truncated: true,
};

const ok: (data: JSONObject) => HTTPResponse<JSONObject> = (
  data: JSONObject,
): HTTPResponse<JSONObject> => {
  return new HTTPResponse<JSONObject>(200, data, {});
};

const pathOf: (call: Array<unknown> | undefined) => string = (
  call: Array<unknown> | undefined,
): string => {
  const url: URL = (call?.[0] as { url: URL }).url;

  return new globalThis.URL(url.toString()).pathname;
};

async function renderPage(element: ReactElement): Promise<void> {
  render(<MemoryRouter>{element}</MemoryRouter>);

  await act(async () => {
    for (let i: number = 0; i < 8; i++) {
      await Promise.resolve();
    }
  });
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

describe("reading the answers", () => {
  test("a health answer of the contract's shape is read as it is", () => {
    const parsed: ReturnType<typeof parseCommunityOperationsHealth> =
      parseCommunityOperationsHealth(HEALTH_ANSWER);

    expect(
      parsed?.checks.map((check: CommunityCheck) => {
        return check.id;
      }),
    ).toEqual(["postgres", "clickhouse", "redis"]);
    expect(parsed?.queries).toHaveLength(2);
  });

  test.each([
    ["no generatedAt", { ...HEALTH_ANSWER, generatedAt: undefined }],
    ["checks not a list", { ...HEALTH_ANSWER, checks: {} }],
    [
      "a status outside the contract",
      {
        ...HEALTH_ANSWER,
        checks: [
          {
            id: "x",
            label: "X",
            status: "ok",
            durationMs: 1,
            details: "",
          },
        ],
      },
    ],
    [
      "a duration that is no number",
      {
        ...HEALTH_ANSWER,
        checks: [
          {
            id: "x",
            label: "X",
            status: "healthy",
            durationMs: "1",
            details: "",
          },
        ],
      },
    ],
    [
      "a diagnostic without an id",
      {
        ...HEALTH_ANSWER,
        queries: [{ id: "", label: "X", description: "" }],
      },
    ],
  ])(
    "a health answer with %s is not guessed at",
    (_why: string, value: unknown) => {
      expect(parseCommunityOperationsHealth(value)).toBeNull();
    },
  );

  test("a query result keeps its cells' types, null included", () => {
    expect(parseCommunityQueryResult(QUERY_ANSWER)).toEqual(QUERY_ANSWER);
  });

  test.each([
    ["no truncated flag", { ...QUERY_ANSWER, truncated: undefined }],
    ["a column that is no text", { ...QUERY_ANSWER, columns: ["a", 1] }],
    ["a row that is no list", { ...QUERY_ANSWER, rows: [{ a: 1 }] }],
    ["an object in a cell", { ...QUERY_ANSWER, rows: [[{ a: 1 }]] }],
  ])(
    "a query result with %s is not guessed at",
    (_why: string, value: unknown) => {
      expect(parseCommunityQueryResult(value)).toBeNull();
    },
  );

  test("checks are counted by status and read worst first, in the server's order within each", () => {
    const checks: Array<CommunityCheck> =
      parseCommunityOperationsHealth(HEALTH_ANSWER)!.checks;

    expect(countCommunityChecks(checks)).toEqual({
      healthy: 1,
      degraded: 1,
      unavailable: 1,
    });
    expect(
      sortCommunityChecks(checks).map((check: CommunityCheck) => {
        return check.id;
      }),
    ).toEqual(["redis", "clickhouse", "postgres"]);
  });

  test("the CSV quotes what needs quoting and never hands a spreadsheet a formula", () => {
    const result: CommunityQueryResult = {
      id: "x",
      columns: ["name", "count"],
      rows: [
        ['a, "b"', -3],
        ["=SUM(A1)", null],
        ["line\nbreak", true],
      ],
      truncated: false,
    };

    expect(buildCommunityQueryCsv(result)).toBe(
      'name,count\r\n"a, ""b""",-3\r\n\'=SUM(A1),\r\n"line\nbreak",true\r\n',
    );
  });

  test("the CSV file is named for its diagnostic, file-safe", () => {
    expect(
      communityQueryCsvFileName(
        "../pg connections",
        new Date("2026-12-06T10:00:00.000Z"),
      ),
    ).toBe("pg-connections-2026-12-06T10-00-00.csv");
  });

  test("the picked diagnostic is the chosen one while listed, else the first", () => {
    const queries: Array<{ id: string; label: string; description: string }> = [
      { id: "a", label: "A", description: "" },
      { id: "b", label: "B", description: "" },
    ];

    expect(pickDiagnosticId(queries, "b")).toBe("b");
    expect(pickDiagnosticId(queries, "gone")).toBe("a");
    expect(pickDiagnosticId([], "b")).toBe("");
  });
});

describe("which servers have Operations", () => {
  test.each([
    ["self-hosted Community", false, false, true],
    ["self-hosted Enterprise", true, false, false],
    ["OneUptime Cloud", false, true, false],
  ])(
    "%s",
    (
      _server: string,
      isEnterprise: boolean,
      isBilling: boolean,
      shown: boolean,
    ) => {
      enterpriseEditionForTest = isEnterprise;
      billingEnabledForTest = isBilling;

      expect(isCommunityOperationsAvailable()).toBe(shown);
    },
  );
});

describe("Live Checks", () => {
  test("reads the health route and shows what is down first, with the summary", async () => {
    mockGet.mockResolvedValue(ok(HEALTH_ANSWER));

    await renderPage(<HealthLiveChecks />);

    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(pathOf(mockGet.mock.calls[0])).toBe(
      `/api${COMMUNITY_OPERATIONS_HEALTH_ROUTE}`,
    );

    const summary: HTMLElement = screen.getByTestId(
      LIVE_CHECKS_SUMMARY_TEST_ID,
    );
    expect(summary).toHaveAttribute("role", "status");
    expect(summary).toHaveTextContent(CommunityOperationsCopy.someUnavailable);

    const rows: Array<HTMLElement> = screen.getAllByRole("listitem");
    expect(
      rows.map((row: HTMLElement): string => {
        return within(row).getByText(/PostgreSQL|ClickHouse|Valkey/)
          .textContent as string;
      }),
    ).toEqual(["Valkey", "ClickHouse", "PostgreSQL"]);
    expect(rows[0]).toHaveTextContent("Connection refused");
    expect(rows[2]).toHaveTextContent("12");
  });

  test("Refresh runs the checks again", async () => {
    mockGet.mockResolvedValue(ok(HEALTH_ANSWER));

    await renderPage(<HealthLiveChecks />);
    fireEvent.click(screen.getByRole("button", { name: /Refresh/ }));

    await waitFor(() => {
      expect(mockGet).toHaveBeenCalledTimes(2);
    });
  });

  test("all healthy says so in one line", async () => {
    mockGet.mockResolvedValue(
      ok({
        ...HEALTH_ANSWER,
        checks: [(HEALTH_ANSWER["checks"] as Array<JSONObject>)[0]!],
      }),
    );

    await renderPage(<HealthLiveChecks />);

    expect(screen.getByTestId(LIVE_CHECKS_SUMMARY_TEST_ID)).toHaveTextContent(
      CommunityOperationsCopy.allHealthy,
    );
  });

  test("a failed read says what failed, with the server's words", async () => {
    mockGet.mockResolvedValue(
      new HTTPErrorResponse(500, { error: "boom" }, {}),
    );

    await renderPage(<HealthLiveChecks />);

    expect(screen.queryByTestId(LIVE_CHECKS_SUMMARY_TEST_ID)).toBeNull();
    expect(screen.getByText("boom", { exact: false })).toBeInTheDocument();
  });

  test("an answer of another shape is not drawn", async () => {
    mockGet.mockResolvedValue(ok({ checks: "nope" }));

    await renderPage(<HealthLiveChecks />);

    expect(screen.queryByTestId(LIVE_CHECKS_SUMMARY_TEST_ID)).toBeNull();
    expect(
      screen.getByText(CommunityOperationsCopy.notUnderstood, {
        exact: false,
      }),
    ).toBeInTheDocument();
  });

  test.each([
    ["the Enterprise Edition", true, false],
    ["OneUptime Cloud", false, true],
  ])(
    "on %s the page says where to look and asks nothing",
    async (_server: string, isEnterprise: boolean, isBilling: boolean) => {
      enterpriseEditionForTest = isEnterprise;
      billingEnabledForTest = isBilling;

      await renderPage(<HealthLiveChecks />);

      expect(
        screen.getByTestId(OPERATIONS_UNAVAILABLE_TEST_ID),
      ).toBeInTheDocument();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );
});

describe("Diagnostic Queries", () => {
  test("lists the server's diagnostics with the first picked, and runs the chosen one by id only", async () => {
    mockGet.mockResolvedValue(ok(HEALTH_ANSWER));
    mockPost.mockResolvedValue(ok(QUERY_ANSWER));

    await renderPage(<HealthDiagnosticQueries />);

    const radios: Array<HTMLElement> = screen.getAllByRole("radio");
    expect(radios).toHaveLength(2);
    expect(radios[0]).toBeChecked();
    expect(
      screen.getByRole("group", {
        name: CommunityOperationsCopy.queriesLegend,
      }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/ClickHouse parts/));
    expect(radios[1]).toBeChecked();

    fireEvent.click(
      screen.getByRole("button", { name: CommunityOperationsCopy.runQuery }),
    );

    await waitFor(() => {
      expect(screen.getByTestId(DIAGNOSTIC_RESULT_TEST_ID)).toHaveTextContent(
        "Log",
      );
    });

    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(pathOf(mockPost.mock.calls[0])).toBe(
      `/api${COMMUNITY_OPERATIONS_QUERY_ROUTE}`,
    );
    expect((mockPost.mock.calls[0]?.[0] as { data: JSONObject }).data).toEqual({
      id: "ch-parts",
    });

    const result: HTMLElement = screen.getByTestId(DIAGNOSTIC_RESULT_TEST_ID);
    expect(
      within(result)
        .getAllByRole("columnheader")
        .map((th: HTMLElement) => {
          return th.textContent;
        }),
    ).toEqual(["table", "parts", "active"]);
    expect(within(result).getAllByRole("row")).toHaveLength(3);
    expect(result).toHaveTextContent("true");
    // A null cell is the quiet dash, not the word "null".
    expect(result).not.toHaveTextContent("null");
    expect(within(result).getByTestId("table-empty-value")).toBeInTheDocument();
    expect(result).toHaveTextContent(CommunityOperationsCopy.truncated);
    expect(
      screen.getByRole("button", { name: CommunityOperationsCopy.downloadCsv }),
    ).toBeInTheDocument();
  });

  test("a diagnostic that fails to run says so", async () => {
    mockGet.mockResolvedValue(ok(HEALTH_ANSWER));
    mockPost.mockResolvedValue(
      new HTTPErrorResponse(400, { error: "Unknown diagnostic" }, {}),
    );

    await renderPage(<HealthDiagnosticQueries />);
    fireEvent.click(
      screen.getByRole("button", { name: CommunityOperationsCopy.runQuery }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(CommunityOperationsCopy.queryNotRun, {
          exact: false,
        }),
      ).toBeInTheDocument();
    });
    expect(
      screen.getByText("Unknown diagnostic", { exact: false }),
    ).toBeInTheDocument();
  });

  test("no diagnostics listed says so, with nothing to run", async () => {
    mockGet.mockResolvedValue(ok({ ...HEALTH_ANSWER, queries: [] }));

    await renderPage(<HealthDiagnosticQueries />);

    expect(
      screen.getByText(CommunityOperationsCopy.noQueries),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: CommunityOperationsCopy.runQuery }),
    ).toBeNull();
  });

  test("on the Enterprise Edition the page says where to look and asks nothing", async () => {
    enterpriseEditionForTest = true;

    await renderPage(<HealthDiagnosticQueries />);

    expect(
      screen.getByTestId(OPERATIONS_UNAVAILABLE_TEST_ID),
    ).toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });
});
