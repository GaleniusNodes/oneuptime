import {
  SettingGroupDefinition,
  SettingTemplatePart,
  SettingType,
} from "../../../../packages/Common/Types/Configuration/Setting";

const GaleniusCommunitySettings: SettingGroupDefinition = {
  id: "galenius-community",
  title: "Galenius Community fork",
  template: SettingTemplatePart.Start,
  settings: [
    {
      name: "ONEUPTIME_COMMUNITY_BRAND",
      type: SettingType.Enum,
      values: ["galenius"],
      isExact: true,
      description: "Use the Galenius Uptime name, logo, icon and accent color.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_HIDE_STATUS_PAGE_CREDIT",
      type: SettingType.Boolean,
      defaultValue: "false",
      isExact: true,
      description: "Hide the product credit on published status pages.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_SESSION_POLICY",
      type: SettingType.String,
      description: "A JSON object that sets sign-in and idle session limits.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_AUDIT_STDOUT",
      type: SettingType.Boolean,
      defaultValue: "false",
      isExact: true,
      description: "Write JSON audit events to container stdout.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_AUDIT_HISTORY",
      type: SettingType.Boolean,
      defaultValue: "false",
      isExact: true,
      description: "Keep searchable audit history in ClickHouse for 30 days.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_IP_ALLOWLISTS",
      type: SettingType.String,
      description:
        "A JSON map of allowed addresses and ranges for status pages, dashboards and forms.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_TELEMETRY_RETENTION",
      type: SettingType.String,
      description:
        "JSON retention rules for new telemetry by signal, project or resource.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_STATUS_PAGE_POLICIES",
      type: SettingType.String,
      description:
        "A JSON map of private reader session limits and subscriber restrictions by status page.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_DATABASE_HEALTH_ALERTS",
      type: SettingType.Boolean,
      defaultValue: "false",
      isExact: true,
      description: "Email master admins about PostgreSQL and Valkey health.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_POSTGRES_CAPACITY_GIB",
      type: SettingType.Number,
      defaultValue: "0",
      min: 0,
      description:
        "The PostgreSQL storage budget in GiB. Set to 0 to skip database size alerts.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_POSTGRES_WAL_BUDGET_GIB",
      type: SettingType.Number,
      defaultValue: "10",
      min: 0,
      description:
        "The PostgreSQL replication slot WAL budget in GiB. Set to 0 to skip replication slot WAL alerts.",
      helm: null,
      template: { value: "10" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_SCIM_CONNECTIONS",
      type: SettingType.String,
      isSecret: true,
      description:
        "A JSON map of SCIM provisioning connections and their credential digests.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_TEAM_COMPLIANCE",
      type: SettingType.String,
      description: "A JSON map of notification policy rules by team.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_ROLE_POLICY",
      type: SettingType.String,
      description: "A JSON map of managed roles and permissions by project.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_POSTGRES_QUERY_URL",
      type: SettingType.String,
      isSecret: true,
      description: "The connection URL for read-only PostgreSQL queries.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_CLICKHOUSE_QUERY_URL",
      type: SettingType.String,
      isSecret: true,
      description: "The connection URL for read-only ClickHouse queries.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_VALKEY_QUERY_URL",
      type: SettingType.String,
      isSecret: true,
      description: "The connection URL for read-only Valkey commands.",
      helm: null,
      template: { value: "" },
    },
    {
      name: "ONEUPTIME_COMMUNITY_NOTIFICATION_CHANNELS",
      type: SettingType.String,
      isSecret: true,
      description:
        "A JSON map of notification webhook destinations, signing secrets and event filters.",
      helm: null,
      template: { value: "" },
    },
  ],
};

export default GaleniusCommunitySettings;
