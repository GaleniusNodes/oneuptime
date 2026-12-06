import { describe, expect, test } from "@jest/globals";
import fs from "fs";
import nodePath from "path";

/*
 * OneUptime Health > Operations (Live Checks, Diagnostic Queries) is the
 * self-hosted Community installation's own operations view, written for
 * this fork. It is reached through hand-written wirings that fail quietly
 * when one goes missing - a PageMap key, a RouteMap route, a PageRoute in
 * App.tsx, a side-menu entry, a Cmd+K entry - and it must stay apart from
 * the Enterprise screens: no ee/ import, no Enterprise plugin, and the
 * Enterprise Query Console's shell left exactly as it decides today.
 *
 * Source text is read rather than imported (these files render React and
 * read `window`), with comments stripped so prose cannot satisfy a check.
 */

const ADMIN_DASHBOARD_SRC: string = nodePath.join(
  __dirname,
  "../../FeatureSet/AdminDashboard/src",
);

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function read(relativePath: string): string {
  return stripComments(
    fs.readFileSync(nodePath.join(ADMIN_DASHBOARD_SRC, relativePath), "utf8"),
  );
}

const OPERATIONS_FILES: ReadonlyArray<string> = [
  "Pages/Health/LiveChecks.tsx",
  "Pages/Health/DiagnosticQueries.tsx",
  "Pages/Health/CommunityOperationsAnswer.ts",
  "Pages/Health/CommunityOperationsApi.ts",
  "Pages/Health/CommunityOperationsAvailability.ts",
  "Pages/Health/CommunityOperationsCopy.ts",
  "Pages/Health/OperationsUnavailable.tsx",
  "Pages/Health/useCommunityOperationsHealth.ts",
];

describe("Health > Operations is wired", () => {
  test("each page has a PageMap key and a route under /admin/health", () => {
    const pageMap: string = read("Utils/PageMap.ts");
    const routeMap: string = read("Utils/RouteMap.ts");

    expect(pageMap).toMatch(/HEALTH_LIVE_CHECKS = "HEALTH_LIVE_CHECKS"/);
    expect(pageMap).toMatch(
      /HEALTH_DIAGNOSTIC_QUERIES = "HEALTH_DIAGNOSTIC_QUERIES"/,
    );
    expect(routeMap).toMatch(
      /\[PageMap\.HEALTH_LIVE_CHECKS\]: new Route\(`\/admin\/health\/live-checks`\)/,
    );
    expect(routeMap).toMatch(
      /\[PageMap\.HEALTH_DIAGNOSTIC_QUERIES\]: new Route\(\s*`\/admin\/health\/diagnostic-queries`/,
    );
  });

  test("App.tsx routes both pages", () => {
    const app: string = read("App.tsx");

    expect(app).toMatch(
      /import HealthLiveChecks from "\.\/Pages\/Health\/LiveChecks"/,
    );
    expect(app).toMatch(
      /import HealthDiagnosticQueries from "\.\/Pages\/Health\/DiagnosticQueries"/,
    );
    expect(app).toMatch(
      /RouteMap\[PageMap\.HEALTH_LIVE_CHECKS\][\s\S]{0,80}element=\{<HealthLiveChecks \/>\}/,
    );
    expect(app).toMatch(
      /RouteMap\[PageMap\.HEALTH_DIAGNOSTIC_QUERIES\][\s\S]{0,80}element=\{<HealthDiagnosticQueries \/>\}/,
    );
  });

  test("the Health menu lists both under Operations, only where Operations is available", () => {
    const menu: string = read("Pages/Health/SideMenu.tsx");
    const gated: RegExpMatchArray | null = menu.match(
      /isCommunityOperationsAvailable\(\) \?([\s\S]*?): \(\s*<><\/>\s*\)/,
    );

    expect(gated).not.toBeNull();
    expect(gated![1]).toMatch(/<SideMenuSection title="Operations">/);
    expect(gated![1]).toMatch(/PageMap\.HEALTH_LIVE_CHECKS/);
    expect(gated![1]).toMatch(/PageMap\.HEALTH_DIAGNOSTIC_QUERIES/);
  });

  test("Cmd+K finds both only where Operations is available", () => {
    const index: string = read(
      "Components/CommandPalette/AdminPageSearchIndex.ts",
    );

    expect(index).toMatch(
      /if \(isCommunityOperationsAvailable\(\)\) \{\s*entries\.push\(\.\.\.COMMUNITY_OPERATIONS_PAGES\);/,
    );
    expect(index).toMatch(/page: PageMap\.HEALTH_LIVE_CHECKS/);
    expect(index).toMatch(/page: PageMap\.HEALTH_DIAGNOSTIC_QUERIES/);
  });

  test("the Health overview links to both, only where Operations is available", () => {
    const overview: string = read("Pages/Health/CommunityHealthOverview.tsx");

    expect(overview).toMatch(
      /isCommunityOperationsAvailable\(\) \?[\s\S]{0,400}COMMUNITY_OPERATIONS_TOOLS/,
    );
  });
});

describe("Health > Operations stays Community's own", () => {
  test("available on self-hosted Community only: not Enterprise, not Cloud", () => {
    const availability: string = read(
      "Pages/Health/CommunityOperationsAvailability.ts",
    );

    expect(availability).toMatch(
      /return !IS_ENTERPRISE_EDITION && !BILLING_ENABLED;/,
    );
  });

  test.each(OPERATIONS_FILES)(
    "%s imports nothing from ee/ or the Enterprise plugin door",
    (file: string) => {
      const source: string = read(file);

      expect(source).not.toMatch(/from "[^"]*\bee\//);
      expect(source).not.toMatch(/@oneuptime\/ee-admin-dashboard/);
      expect(source).not.toMatch(/getAdminDashboardPlugins|EnterprisePlugin/);
    },
  );

  test("the API calls only the two community-operations routes, sending a diagnostic's id", () => {
    const answer: string = read("Pages/Health/CommunityOperationsAnswer.ts");
    const api: string = read("Pages/Health/CommunityOperationsApi.ts");

    expect(answer).toMatch(
      /COMMUNITY_OPERATIONS_HEALTH_ROUTE: string =\s*"\/community-operations\/health"/,
    );
    expect(answer).toMatch(
      /COMMUNITY_OPERATIONS_QUERY_ROUTE: string =\s*"\/community-operations\/query"/,
    );
    expect(api).toMatch(/URL\.fromURL\(APP_API_URL\)/);
    expect(api).toMatch(/API\.get<JSONObject>/);
    expect(api).toMatch(/API\.post<JSONObject>[\s\S]{0,160}data: \{ id \}/);
  });

  test("the Enterprise Query Console's shell decides as it did", () => {
    const queryConsole: string = read("Pages/Health/QueryConsole.tsx");

    expect(queryConsole).toMatch(
      /plugin=\{getAdminDashboardPlugins\(\)\.HealthQueryConsole\}/,
    );
    expect(queryConsole).toMatch(
      /isEligible=\{IS_ENTERPRISE_EDITION && !BILLING_ENABLED\}/,
    );
    expect(queryConsole).not.toMatch(/CommunityOperations/);
  });
});
