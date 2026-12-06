import PageMap from "../../Utils/PageMap";
import RouteMap, { RouteUtil } from "../../Utils/RouteMap";
import Route from "Common/Types/API/Route";
import IconProp from "Common/Types/Icon/IconProp";
import SideMenu from "Common/UI/Components/SideMenu/SideMenu";
import SideMenuItem from "Common/UI/Components/SideMenu/SideMenuItem";
import SideMenuSection from "Common/UI/Components/SideMenu/SideMenuSection";
import { isCommunityOperationsAvailable } from "./CommunityOperationsAvailability";
import React, { ReactElement } from "react";

const HealthSideMenu: () => JSX.Element = (): ReactElement => {
  return (
    <SideMenu>
      <SideMenuSection title="Overview">
        <SideMenuItem
          link={{
            title: "Instance Overview",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH] as Route,
            ),
          }}
          icon={IconProp.Activity}
        />
        <SideMenuItem
          link={{
            title: "Capacity",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_CAPACITY] as Route,
            ),
          }}
          icon={IconProp.ChartPie}
        />
        <SideMenuItem
          link={{
            title: "Background Queues",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_QUEUES] as Route,
            ),
          }}
          icon={IconProp.QueueList}
        />
        <SideMenuItem
          link={{
            title: "Instance Logs",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_INSTANCE_LOGS] as Route,
            ),
          }}
          icon={IconProp.Logs}
        />
      </SideMenuSection>

      {/*
       * Operations: the self-hosted Community installation's own live
       * service checks and read-only diagnostics. Listed there only - an
       * Enterprise server keeps its Health pages and Query Console as they
       * are, and Cloud runs nothing instance-level - and open, since on
       * Community it is where "is this instance healthy?" is answered.
       */}
      {isCommunityOperationsAvailable() ? (
        <SideMenuSection title="Operations">
          <SideMenuItem
            link={{
              title: "Live Checks",
              to: RouteUtil.populateRouteParams(
                RouteMap[PageMap.HEALTH_LIVE_CHECKS] as Route,
              ),
            }}
            icon={IconProp.Heartbeat}
          />
          <SideMenuItem
            link={{
              title: "Diagnostic Queries",
              to: RouteUtil.populateRouteParams(
                RouteMap[PageMap.HEALTH_DIAGNOSTIC_QUERIES] as Route,
              ),
            }}
            icon={IconProp.TableCells}
          />
        </SideMenuSection>
      ) : (
        <></>
      )}

      <SideMenuSection title="Datastores">
        <SideMenuItem
          link={{
            title: "PostgreSQL",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_POSTGRES] as Route,
            ),
          }}
          icon={IconProp.Database}
        />
        <SideMenuItem
          link={{
            title: "ClickHouse",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_CLICKHOUSE] as Route,
            ),
          }}
          icon={IconProp.Database}
        />
        <SideMenuItem
          link={{
            title: "Valkey",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_REDIS] as Route,
            ),
          }}
          icon={IconProp.Database}
        />
        <SideMenuItem
          link={{
            title: "Query Console",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_QUERY] as Route,
            ),
          }}
          icon={IconProp.Terminal}
        />
      </SideMenuSection>

      {/*
       * Overview and Datastores answer "is this instance healthy?", which is
       * what this menu is opened for. Diagnostics and Maintenance are for
       * digging deeper or for the odd upgrade and support request, so they
       * fold down to their titles until opened, and open by themselves on
       * their own pages.
       */}
      <SideMenuSection title="Diagnostics" defaultCollapsed={true}>
        <SideMenuItem
          link={{
            title: "Diagnostic Logs",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_LOGS] as Route,
            ),
          }}
          icon={IconProp.List}
        />
        <SideMenuItem
          link={{
            title: "Telemetry",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_TELEMETRY] as Route,
            ),
          }}
          icon={IconProp.ChartBar}
        />
        <SideMenuItem
          link={{
            title: "Global Probes",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_PROBES] as Route,
            ),
          }}
          icon={IconProp.Signal}
        />
      </SideMenuSection>

      {/*
       * Governance: the self-hosted Community installation's audit history,
       * team compliance and role policies. Gated as Operations is, and
       * folded: they are for the odd review, not for "is this instance
       * healthy?", and open by themselves on their own pages.
       */}
      {isCommunityOperationsAvailable() ? (
        <SideMenuSection title="Governance" defaultCollapsed={true}>
          <SideMenuItem
            link={{
              title: "Audit History",
              to: RouteUtil.populateRouteParams(
                RouteMap[PageMap.HEALTH_AUDIT_HISTORY] as Route,
              ),
            }}
            icon={IconProp.ClipboardDocumentList}
          />
          <SideMenuItem
            link={{
              title: "Team Compliance",
              to: RouteUtil.populateRouteParams(
                RouteMap[PageMap.HEALTH_TEAM_COMPLIANCE] as Route,
              ),
            }}
            icon={IconProp.ShieldCheck}
          />
          <SideMenuItem
            link={{
              title: "Role Policies",
              to: RouteUtil.populateRouteParams(
                RouteMap[PageMap.HEALTH_ROLE_POLICIES] as Route,
              ),
            }}
            icon={IconProp.Lock}
          />
        </SideMenuSection>
      ) : (
        <></>
      )}

      <SideMenuSection title="Maintenance" defaultCollapsed={true}>
        <SideMenuItem
          link={{
            title: "Migrations",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_MIGRATIONS] as Route,
            ),
          }}
          icon={IconProp.Database}
        />
        <SideMenuItem
          link={{
            title: "Support Bundle",
            to: RouteUtil.populateRouteParams(
              RouteMap[PageMap.HEALTH_SUPPORT_BUNDLE] as Route,
            ),
          }}
          icon={IconProp.File}
        />
      </SideMenuSection>
    </SideMenu>
  );
};

export default HealthSideMenu;
