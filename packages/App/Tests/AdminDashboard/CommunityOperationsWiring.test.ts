import { describe, expect, test } from "@jest/globals";
import { escapeRegExp } from "Common/Utils/RegExpEscape";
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

/*
 * App.tsx loads every page when it is first opened (18.8): a page is a
 * `const Name: LazyPage = lazy(() => import("./Pages/..."))`, not a static
 * import.
 */
function lazyPage(component: string, file: string): RegExp {
  return new RegExp(
    `const ${component}: LazyPage = lazy\\(\\(\\) => \\{\\s*return import\\("\\./Pages/Health/${escapeRegExp(file)}"\\);\\s*\\}\\);`,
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
  "Pages/Health/AuditHistory.tsx",
  "Pages/Health/TeamCompliance.tsx",
  "Pages/Health/RolePolicies.tsx",
  "Pages/Health/DatabaseQueryCard.tsx",
  "Pages/Health/CommunityGovernanceAnswer.ts",
  "Pages/Health/CommunityGovernanceApi.ts",
  "Pages/Health/CommunityGovernanceCopy.ts",
  "Pages/Health/CommunityResultTable.tsx",
  "Pages/Health/GovernanceField.tsx",
];

// Health > Governance: each page, its PageMap key, route and App.tsx import.
const GOVERNANCE_PAGES: ReadonlyArray<{
  key: string;
  path: string;
  component: string;
  file: string;
}> = [
  {
    key: "HEALTH_AUDIT_HISTORY",
    path: "/admin/health/audit-history",
    component: "HealthAuditHistory",
    file: "AuditHistory",
  },
  {
    key: "HEALTH_TEAM_COMPLIANCE",
    path: "/admin/health/team-compliance",
    component: "HealthTeamCompliance",
    file: "TeamCompliance",
  },
  {
    key: "HEALTH_ROLE_POLICIES",
    path: "/admin/health/role-policies",
    component: "HealthRolePolicies",
    file: "RolePolicies",
  },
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

    // Every Admin Dashboard page loads when it is first opened (18.8).
    expect(app).toMatch(lazyPage("HealthLiveChecks", "LiveChecks"));
    expect(app).toMatch(
      lazyPage("HealthDiagnosticQueries", "DiagnosticQueries"),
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

  /*
   * OneUptime Health's Overview holds its tiles and nothing else (#13558):
   * Operations is reached from its own open section of the menu, beside
   * Overview, and from Cmd+K, never from a grid of links on the landing
   * page. The Community overview card that linked them left with it.
   */
  test("the Health overview stays tiles only: Operations opens from its open menu section", () => {
    const menu: string = read("Pages/Health/SideMenu.tsx");
    const landing: string = read("Pages/Health/Index.tsx");

    expect(menu).toMatch(/<SideMenuSection title="Operations">/);
    expect(menu).not.toMatch(
      /<SideMenuSection title="Operations" defaultCollapsed/,
    );
    expect(landing).not.toMatch(
      /HEALTH_LIVE_CHECKS|HEALTH_DIAGNOSTIC_QUERIES|CommunityHealthOverview|COMMUNITY_OPERATIONS/,
    );
    expect(
      fs.existsSync(
        nodePath.join(
          ADMIN_DASHBOARD_SRC,
          "Pages/Health/CommunityHealthOverview.tsx",
        ),
      ),
    ).toBe(false);
  });
});

describe("Health > Governance is wired, gated as Operations is", () => {
  test.each(GOVERNANCE_PAGES)(
    "$key has a PageMap key, a route and a PageRoute",
    (page: { key: string; path: string; component: string; file: string }) => {
      const pageMap: string = read("Utils/PageMap.ts");
      const routeMap: string = read("Utils/RouteMap.ts");
      const app: string = read("App.tsx");

      expect(pageMap).toContain(`${page.key} = "${page.key}"`);
      expect(routeMap).toMatch(
        new RegExp(
          `\\[PageMap\\.${page.key}\\]: new Route\\(\\s*\`${escapeRegExp(page.path)}\``,
        ),
      );
      expect(app).toMatch(lazyPage(page.component, page.file));
      expect(app).toMatch(
        new RegExp(
          `RouteMap\\[PageMap\\.${page.key}\\][\\s\\S]{0,80}element=\\{<${page.component} \\/>\\}`,
        ),
      );
    },
  );

  test("the Health menu lists them under a folded Governance, only where Operations is available", () => {
    const menu: string = read("Pages/Health/SideMenu.tsx");
    const gated: Array<RegExpMatchArray> = [
      ...menu.matchAll(
        /isCommunityOperationsAvailable\(\) \?([\s\S]*?): \(\s*<><\/>\s*\)/g,
      ),
    ];
    const governance: RegExpMatchArray | undefined = gated.find(
      (match: RegExpMatchArray): boolean => {
        return match[1]!.includes('title="Governance"');
      },
    );

    expect(governance).toBeDefined();
    expect(governance![1]).toMatch(
      /<SideMenuSection title="Governance" defaultCollapsed=\{true\}>/,
    );
    for (const page of GOVERNANCE_PAGES) {
      expect(governance![1]).toContain(`PageMap.${page.key}`);
    }
  });

  test("Cmd+K reaches them only where Operations is available", () => {
    const index: string = read(
      "Components/CommandPalette/AdminPageSearchIndex.ts",
    );
    const operationsPages: string =
      index.match(
        /COMMUNITY_OPERATIONS_PAGES: ReadonlyArray<AdminPageIndexEntry> = \[([\s\S]*?)\n\];/,
      )?.[1] || "";

    for (const page of GOVERNANCE_PAGES) {
      expect(operationsPages).toContain(`page: PageMap.${page.key}`);
    }
  });

  test.each(GOVERNANCE_PAGES)(
    "$file shows its console only where Operations is available",
    (page: { key: string; path: string; component: string; file: string }) => {
      const source: string = read(`Pages/Health/${page.file}.tsx`);

      expect(source).toMatch(
        /isCommunityOperationsAvailable\(\) \?\s*\(?\s*<\w+Console \/>\s*\)?\s*:\s*\(\s*<OperationsUnavailable/,
      );
    },
  );

  test("the Governance API calls only its four community-operations routes", () => {
    const answer: string = read("Pages/Health/CommunityGovernanceAnswer.ts");
    const api: string = read("Pages/Health/CommunityGovernanceApi.ts");

    expect(answer).toMatch(
      /COMMUNITY_AUDIT_ROUTE: string = "\/community-operations\/audit"/,
    );
    expect(answer).toMatch(
      /COMMUNITY_DATABASE_QUERY_ROUTE: string =\s*"\/community-operations\/database-query"/,
    );
    expect(answer).toContain(
      "`/community-operations/team-compliance/${encodeURIComponent(teamId)}`",
    );
    expect(answer).toContain(
      "`/community-operations/roles/${encodeURIComponent(projectId)}/apply`",
    );
    expect(api).toMatch(/URL\.fromURL\(APP_API_URL\)/);
    // Applying a role policy sends an empty body; nothing else is posted there.
    expect(api).toMatch(
      /communityRolePolicyApplyRoute\(projectId\)\),\s*data: \{\},/,
    );
    expect(api.match(/community-operations/g)).toBeNull();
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
