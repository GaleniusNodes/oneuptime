import { translationKey } from "Common/Types/Translator";
import { CommunityCheckStatus } from "./CommunityOperationsAnswer";

/*
 * THE WORDS OF OneUptime Health > Operations (Live Checks and Diagnostic
 * Queries), the self-hosted Community installation's own operations pages.
 *
 * Kept free of React so the pages and their tests read these exact strings.
 * Each is a key of the Admin Dashboard's locales, in every language. What
 * the server sends (a check's label and details, a diagnostic's label and
 * description, a result's columns and cells) is drawn as it came: it is the
 * server's own text, not OneUptime's words.
 */

export const LIVE_CHECKS_TEST_ID: string = "community-live-checks";
export const LIVE_CHECKS_SUMMARY_TEST_ID: string =
  "community-live-checks-summary";
export const DIAGNOSTIC_QUERIES_TEST_ID: string =
  "community-diagnostic-queries";
export const DIAGNOSTIC_RESULT_TEST_ID: string = "community-diagnostic-result";
export const OPERATIONS_UNAVAILABLE_TEST_ID: string =
  "community-operations-unavailable";

export const CommunityOperationsCopy: {
  sectionTitle: string;
  liveChecksTitle: string;
  diagnosticQueriesTitle: string;
  liveChecksToolDescription: string;
  diagnosticQueriesToolDescription: string;
  overviewCardTitle: string;
  overviewCardDescription: string;
  checksCardTitle: string;
  checksCardDescription: string;
  allHealthy: string;
  someDegraded: string;
  someUnavailable: string;
  noChecks: string;
  checkedAt: string;
  duration: string;
  checksNotLoaded: string;
  queriesCardTitle: string;
  queriesCardDescription: string;
  queriesLegend: string;
  noQueries: string;
  runQuery: string;
  resultTitle: string;
  rowCount: string;
  noRows: string;
  truncated: string;
  downloadCsv: string;
  queriesNotLoaded: string;
  queryNotRun: string;
  notUnderstood: string;
  unavailableTitle: string;
  unavailableDescription: string;
} = {
  // The Health side menu's section, and its two entries.
  sectionTitle: translationKey("Operations"),
  liveChecksTitle: translationKey("Live Checks"),
  diagnosticQueriesTitle: translationKey("Diagnostic Queries"),

  // The tiles on the Health overview that open the two pages.
  liveChecksToolDescription: translationKey(
    "Run this server's service checks and see what needs attention.",
  ),
  diagnosticQueriesToolDescription: translationKey(
    "Run a read-only diagnostic this server defines, and download the result.",
  ),
  overviewCardTitle: translationKey("Operations for this server"),
  overviewCardDescription: translationKey(
    "Service checks, diagnostics, audit history and role policies, included with self-hosted Community installations.",
  ),

  // Live Checks.
  checksCardTitle: translationKey("Service checks"),
  checksCardDescription: translationKey(
    "Each check runs when this page opens. Refresh to run them again.",
  ),
  allHealthy: translationKey("All checks are healthy."),
  someDegraded: translationKey("Some checks are degraded."),
  someUnavailable: translationKey("Some services are unavailable."),
  noChecks: translationKey("No checks reported yet."),
  checkedAt: translationKey("Checked {{time}}"),
  // An existing key: the duration as the reader's language writes it.
  duration: translationKey("{{value}} ms"),
  checksNotLoaded: translationKey("The live checks could not be loaded."),

  // Diagnostic Queries.
  queriesCardTitle: translationKey("Choose a diagnostic"),
  queriesCardDescription: translationKey(
    "Read-only queries this server defines. Pick one and run it.",
  ),
  queriesLegend: translationKey("Diagnostics"),
  noQueries: translationKey("No diagnostics are available yet."),
  runQuery: translationKey("Run Query"),
  resultTitle: translationKey("Result"),
  rowCount: translationKey("Rows: {{count}}"),
  noRows: translationKey("The diagnostic returned no rows."),
  truncated: translationKey(
    "Only part of the result is shown: the server cut it short.",
  ),
  downloadCsv: translationKey("Download CSV"),
  queriesNotLoaded: translationKey("The diagnostics could not be loaded."),
  queryNotRun: translationKey("The diagnostic could not be run."),
  notUnderstood: translationKey(
    "The server answered in a form this page cannot read. Check that the server and the Admin Dashboard run the same version.",
  ),

  // Shown in place of either page outside self-hosted Community.
  unavailableTitle: translationKey("Operations"),
  unavailableDescription: translationKey(
    "Live Checks and Diagnostic Queries are part of self-hosted Community installations. Find this server's health in the menu on the left.",
  ),
};

// What a check's chip says.
export const COMMUNITY_CHECK_STATUS_TEXT: Readonly<
  Record<CommunityCheckStatus, string>
> = {
  healthy: translationKey("Healthy"),
  degraded: translationKey("Degraded"),
  unavailable: translationKey("Unavailable"),
};
