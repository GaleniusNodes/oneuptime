import { translationKey } from "Common/Types/Translator";
import {
  CommunityAuditProblem,
  CommunityAuditRange,
  CommunityComplianceReason,
  CommunityDatabaseEngine,
  CommunityDatabaseQueryProblem,
} from "./CommunityGovernanceAnswer";

/*
 * THE WORDS OF HEALTH > GOVERNANCE (Audit History, Team Compliance, Role
 * Policies) AND OF DIAGNOSTIC QUERIES' READ-ONLY QUERY, on a self-hosted
 * Community installation.
 *
 * Kept free of React so the pages and their tests read these exact strings.
 * Each is a key of the Admin Dashboard's locales, in every language. What
 * the server sends (a team's and member's names, IDs, rule and channel
 * codes, a result's columns and cells, a refusal's message) is drawn as it
 * came: it is the server's own text, not OneUptime's words.
 */

export const AUDIT_HISTORY_TEST_ID: string = "community-audit-history";
export const AUDIT_RESULT_TEST_ID: string = "community-audit-result";
export const TEAM_COMPLIANCE_TEST_ID: string = "community-team-compliance";
export const TEAM_COMPLIANCE_RESULT_TEST_ID: string =
  "community-team-compliance-result";
export const ROLE_POLICIES_TEST_ID: string = "community-role-policies";
export const ROLE_POLICY_RESULT_TEST_ID: string =
  "community-role-policy-result";
export const DATABASE_QUERY_TEST_ID: string = "community-database-query";
export const DATABASE_QUERY_RESULT_TEST_ID: string =
  "community-database-query-result";

export const CommunityGovernanceCopy: {
  sectionTitle: string;
  auditHistoryTitle: string;
  teamComplianceTitle: string;
  rolePoliciesTitle: string;
  auditHistoryToolDescription: string;
  teamComplianceToolDescription: string;
  rolePoliciesToolDescription: string;
  unavailableDescription: string;
  nothingToShow: string;
  invalidId: string;

  auditCardTitle: string;
  auditCardDescription: string;
  rangeLabel: string;
  fromLabel: string;
  toLabel: string;
  actionLabel: string;
  actionDescription: string;
  projectIdLabel: string;
  userIdLabel: string;
  resourceIdLabel: string;
  limitLabel: string;
  limitDescription: string;
  searchAudit: string;
  auditResultTitle: string;
  auditNoRows: string;
  auditTruncated: string;
  auditNotLoaded: string;

  complianceCardTitle: string;
  complianceCardDescription: string;
  teamIdLabel: string;
  teamIdDescription: string;
  checkTeam: string;
  complianceResultTitle: string;
  compliantCount: string;
  notCompliantCount: string;
  compliant: string;
  notCompliant: string;
  noMembers: string;
  loadMoreMembers: string;
  ruleDetail: string;
  channelDetail: string;
  severityDetail: string;
  complianceNotLoaded: string;

  rolesCardTitle: string;
  rolesCardDescription: string;
  rolesExplanation: string;
  projectIdDescription: string;
  applyRolePolicy: string;
  applyConfirmDescription: string;
  rolePolicyApplied: string;
  rolesResultTitle: string;
  permissionsAdded: string;
  permissionsRemoved: string;
  permissionsKept: string;
  rolesNotApplied: string;

  queryCardTitle: string;
  runReadOnlyQuery: string;
  queryCardDescription: string;
  databaseLabel: string;
  statementLabel: string;
  statementDescription: string;
  commandLabel: string;
  keyLabel: string;
  keyDescription: string;
  queryNoRows: string;
  queryNotRun: string;
  queryAccessOff: string;
  tooLong: string;
  limitRange: string;
} = {
  // The Health side menu's section, and its three entries.
  sectionTitle: translationKey("Governance"),
  auditHistoryTitle: translationKey("Audit History"),
  teamComplianceTitle: translationKey("Team Compliance"),
  rolePoliciesTitle: translationKey("Role Policies"),

  // The tiles on the Health overview that open the three pages.
  auditHistoryToolDescription: translationKey(
    "Search who changed what on this server, and download the entries.",
  ),
  teamComplianceToolDescription: translationKey(
    "Check which members of a team meet its on-call compliance policy.",
  ),
  rolePoliciesToolDescription: translationKey(
    "Apply this installation's role policy to a project's permissions.",
  ),

  // Shown in place of each page outside self-hosted Community.
  unavailableDescription: translationKey(
    "This page is part of self-hosted Community installations. Find this server's health in the menu on the left.",
  ),

  // A feature this installation has not turned on, or nothing to act on.
  nothingToShow: translationKey("Nothing to show yet"),
  invalidId: translationKey(
    "Enter a valid ID, such as the one in the record's address.",
  ),

  // Audit History.
  auditCardTitle: translationKey("Find audit entries"),
  auditCardDescription: translationKey(
    "Who changed what on this server, newest first. Choose a time range and search.",
  ),
  rangeLabel: translationKey("Time Range"),
  fromLabel: translationKey("From"),
  toLabel: translationKey("To"),
  actionLabel: translationKey("Action"),
  actionDescription: translationKey(
    "Only entries with exactly this action, such as Create or Delete.",
  ),
  projectIdLabel: translationKey("Project ID"),
  userIdLabel: translationKey("User ID"),
  resourceIdLabel: translationKey("Resource ID"),
  limitLabel: translationKey("Row Limit"),
  limitDescription: translationKey(
    "How many entries to read. Empty reads the server's default.",
  ),
  searchAudit: translationKey("Search Audit History"),
  auditResultTitle: translationKey("Audit Entries"),
  auditNoRows: translationKey("No audit entries match these filters."),
  auditTruncated: translationKey(
    "More entries match than are shown. Narrow the time range or raise the row limit.",
  ),
  auditNotLoaded: translationKey("The audit history could not be read."),

  // Team Compliance.
  complianceCardTitle: translationKey("Check a team"),
  complianceCardDescription: translationKey(
    "Shows which members of a team meet the on-call compliance policy this installation defines.",
  ),
  teamIdLabel: translationKey("Team ID"),
  teamIdDescription: translationKey(
    "The ID in the team's address in the Dashboard.",
  ),
  checkTeam: translationKey("Check Team"),
  complianceResultTitle: translationKey("Compliance Results"),
  compliantCount: translationKey("Compliant: {{count}}"),
  notCompliantCount: translationKey("Not compliant: {{count}}"),
  compliant: translationKey("Compliant"),
  notCompliant: translationKey("Not compliant"),
  noMembers: translationKey("This team has no members yet."),
  loadMoreMembers: translationKey("Load More Members"),
  ruleDetail: translationKey("Rule: {{value}}"),
  channelDetail: translationKey("Channel: {{value}}"),
  severityDetail: translationKey("Severity: {{value}}"),
  complianceNotLoaded: translationKey("The team could not be checked."),

  // Role Policies.
  rolesCardTitle: translationKey("Apply a project's role policy"),
  rolesCardDescription: translationKey(
    "Brings a project's team and API key permissions in line with the role policy this installation defines.",
  ),
  rolesExplanation: translationKey(
    "Applying adds the permissions the policy lists and removes the ones it no longer lists. Only permissions a policy added are removed: permissions set by hand are never touched.",
  ),
  projectIdDescription: translationKey(
    "The ID in the project's address in the Dashboard.",
  ),
  applyRolePolicy: translationKey("Apply Role Policy"),
  applyConfirmDescription: translationKey(
    "Apply the role policy to project {{projectId}}? Permissions it added and no longer lists are removed. You may need to confirm it's you.",
  ),
  rolePolicyApplied: translationKey("Role policy applied"),
  rolesResultTitle: translationKey("Last Applied"),
  permissionsAdded: translationKey("Permissions added"),
  permissionsRemoved: translationKey("Permissions removed"),
  permissionsKept: translationKey("Already in place"),
  rolesNotApplied: translationKey("The role policy was not applied."),

  // Diagnostic Queries > Run a read-only query.
  queryCardTitle: translationKey("Run a read-only query"),
  runReadOnlyQuery: translationKey("Run Read-Only Query"),
  queryCardDescription: translationKey(
    "Ask PostgreSQL, ClickHouse or Valkey directly, through the read-only access this installation sets up.",
  ),
  databaseLabel: translationKey("Database"),
  statementLabel: translationKey("Statement"),
  statementDescription: translationKey(
    "One SELECT statement. The server caps how many rows come back.",
  ),
  commandLabel: translationKey("Command"),
  keyLabel: translationKey("Key"),
  keyDescription: translationKey("The key to read, exactly as stored."),
  queryNoRows: translationKey("The query returned no rows."),
  queryNotRun: translationKey("The query could not be run."),
  queryAccessOff: translationKey(
    "Read-only access to this database is not set up",
  ),
  tooLong: translationKey("Shorten this to {{max}} characters or fewer."),
  limitRange: translationKey("Enter a whole number from 1 to {{max}}."),
};

// The time range picker's choices.
export const COMMUNITY_AUDIT_RANGE_TEXT: Readonly<
  Record<CommunityAuditRange, string>
> = {
  "24h": translationKey("Last 24 hours"),
  "7d": translationKey("Last 7 days"),
  "31d": translationKey("Last 31 days"),
  custom: translationKey("Custom range"),
};

// What an audit filter field says is wrong with it.
export const COMMUNITY_AUDIT_PROBLEM_TEXT: Readonly<
  Record<
    Exclude<CommunityAuditProblem, "limitInvalid" | "actionTooLong">,
    string
  >
> = {
  dateMissing: translationKey("Enter a date and time."),
  dateInvalid: translationKey("Enter a valid date and time."),
  endBeforeStart: translationKey("Choose a time after the start."),
  rangeTooLong: translationKey("Choose a range of up to 31 days."),
  uuidInvalid: CommunityGovernanceCopy.invalidId,
};

// Why a member does not meet a compliance rule.
export const COMMUNITY_COMPLIANCE_REASON_TEXT: Readonly<
  Record<CommunityComplianceReason, string>
> = {
  missingVerifiedMethod: translationKey(
    "No verified notification method on this channel.",
  ),
  severityUnavailable: translationKey(
    "The policy names a severity this project does not have.",
  ),
  optedOut: translationKey("Opted out of notifications for this severity."),
  missingPagingRule: translationKey(
    "No on-call notification rule covers this severity.",
  ),
  channelUnavailable: translationKey(
    "This notification channel is turned off on this server.",
  ),
  unknownRule: translationKey(
    "The policy names a rule this server does not know.",
  ),
};

// The database picker's choices: product names, the same in every language.
export const COMMUNITY_DATABASE_ENGINE_TEXT: Readonly<
  Record<CommunityDatabaseEngine, string>
> = {
  postgres: translationKey("PostgreSQL"),
  clickhouse: translationKey("ClickHouse"),
  valkey: translationKey("Valkey"),
};

// What the query form says is wrong with it.
export const COMMUNITY_DATABASE_QUERY_PROBLEM_TEXT: Readonly<
  Record<
    Exclude<CommunityDatabaseQueryProblem, "statementTooLong" | "keyTooLong">,
    string
  >
> = {
  statementMissing: translationKey("Enter a SELECT statement."),
  statementNotSelect: translationKey(
    "Write one SELECT statement, with nothing after it.",
  ),
  commandMissing: translationKey("Choose a command."),
  keyMissing: translationKey("Enter a key."),
};
