import PageMap from "../../Utils/PageMap";
import RouteMap from "../../Utils/RouteMap";
import HealthPage from "./HealthPage";
import { formatHealthDateTime } from "./HealthTime";
import {
  COMMUNITY_CHECK_STATUSES,
  CommunityCheck,
  CommunityCheckCounts,
  CommunityCheckStatus,
  countCommunityChecks,
  sortCommunityChecks,
} from "./CommunityOperationsAnswer";
import { isCommunityOperationsAvailable } from "./CommunityOperationsAvailability";
import {
  COMMUNITY_CHECK_STATUS_TEXT,
  CommunityOperationsCopy,
  LIVE_CHECKS_SUMMARY_TEST_ID,
  LIVE_CHECKS_TEST_ID,
} from "./CommunityOperationsCopy";
import OperationsUnavailable from "./OperationsUnavailable";
import useCommunityOperationsHealth, {
  CommunityOperationsHealthState,
} from "./useCommunityOperationsHealth";
import Route from "Common/Types/API/Route";
import IconProp from "Common/Types/Icon/IconProp";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import { ButtonStyleType } from "Common/UI/Components/Button/Button";
import Card from "Common/UI/Components/Card/Card";
import CardListSkeleton from "Common/UI/Components/Skeleton/CardListSkeleton";
import ErrorMessage from "Common/UI/Components/ErrorMessage/ErrorMessage";
import Icon, { SizeProp } from "Common/UI/Components/Icon/Icon";
import Pill from "Common/UI/Components/Pill/Pill";
import { PillTone } from "Common/UI/Components/Pill/PillTone";
import { Translator } from "Common/UI/Utils/TranslateTemplate";
import useTranslator from "Common/UI/Utils/UseTranslator";
import React, { FunctionComponent, ReactElement, useMemo } from "react";

export const CHECK_STATUS_TONE: Readonly<
  Record<CommunityCheckStatus, PillTone>
> = {
  healthy: PillTone.Success,
  degraded: PillTone.Warning,
  unavailable: PillTone.Danger,
};

// How the summary looks for the worst status among the checks.
const SUMMARY_LOOK: Readonly<
  Record<
    CommunityCheckStatus,
    { icon: IconProp; box: string; iconClass: string; headline: string }
  >
> = {
  healthy: {
    icon: IconProp.CheckCircle,
    box: "border-green-200 bg-green-50",
    iconClass: "text-green-600",
    headline: CommunityOperationsCopy.allHealthy,
  },
  degraded: {
    icon: IconProp.Alert,
    box: "border-yellow-200 bg-yellow-50",
    iconClass: "text-yellow-600",
    headline: CommunityOperationsCopy.someDegraded,
  },
  unavailable: {
    icon: IconProp.Error,
    box: "border-red-200 bg-red-50",
    iconClass: "text-red-600",
    headline: CommunityOperationsCopy.someUnavailable,
  },
};

export const worstCheckStatus: (
  counts: CommunityCheckCounts,
) => CommunityCheckStatus = (
  counts: CommunityCheckCounts,
): CommunityCheckStatus => {
  if (counts.unavailable > 0) {
    return "unavailable";
  }

  return counts.degraded > 0 ? "degraded" : "healthy";
};

interface ChecksSummaryProps {
  checks: ReadonlyArray<CommunityCheck>;
  generatedAt: string;
}

const ChecksSummary: FunctionComponent<ChecksSummaryProps> = (
  props: ChecksSummaryProps,
): ReactElement => {
  const translator: Translator = useTranslator();
  const counts: CommunityCheckCounts = countCommunityChecks(props.checks);
  const look: (typeof SUMMARY_LOOK)[CommunityCheckStatus] =
    SUMMARY_LOOK[worstCheckStatus(counts)];

  return (
    <div
      role="status"
      data-testid={LIVE_CHECKS_SUMMARY_TEST_ID}
      className={`flex flex-col gap-4 rounded-lg border p-4 sm:flex-row sm:items-center sm:justify-between ${look.box}`}
    >
      <div className="flex min-w-0 items-start gap-3">
        <Icon
          icon={look.icon}
          size={SizeProp.Regular}
          className={`mt-0.5 h-5 w-5 flex-shrink-0 ${look.iconClass}`}
        />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-gray-900">
            {translator.translateText(look.headline)}
          </p>
          <p className="mt-0.5 text-xs text-gray-600">
            {translator.translateTemplate(CommunityOperationsCopy.checkedAt, {
              time: formatHealthDateTime(props.generatedAt),
            })}
          </p>
        </div>
      </div>
      <dl className="flex gap-6">
        {COMMUNITY_CHECK_STATUSES.map(
          (status: CommunityCheckStatus): ReactElement => {
            return (
              <div key={status} className="min-w-0">
                <dt className="text-xs text-gray-600">
                  {translator.translateText(
                    COMMUNITY_CHECK_STATUS_TEXT[status],
                  )}
                </dt>
                <dd className="text-lg font-semibold tabular-nums text-gray-900">
                  {translator.formatNumber(counts[status])}
                </dd>
              </div>
            );
          },
        )}
      </dl>
    </div>
  );
};

interface CheckRowProps {
  check: CommunityCheck;
}

const CheckRow: FunctionComponent<CheckRowProps> = (
  props: CheckRowProps,
): ReactElement => {
  const translator: Translator = useTranslator();
  const check: CommunityCheck = props.check;

  return (
    <li className="flex flex-col gap-2 p-4 sm:flex-row sm:items-start sm:gap-4">
      <div className="flex-shrink-0 sm:w-32">
        <Pill
          text={COMMUNITY_CHECK_STATUS_TEXT[check.status]}
          tone={CHECK_STATUS_TONE[check.status]}
        />
      </div>
      <div className="min-w-0 flex-1">
        {/* The server's own words for its check, drawn as they came. */}
        <p dir="auto" className="break-words text-sm font-medium text-gray-900">
          {check.label}
        </p>
        {check.details ? (
          <p
            dir="auto"
            className="mt-1 whitespace-pre-line break-words text-sm text-gray-600"
          >
            {check.details}
          </p>
        ) : (
          <></>
        )}
      </div>
      <div className="flex-shrink-0 text-xs tabular-nums text-gray-500 sm:text-end">
        {translator.translateTemplate(CommunityOperationsCopy.duration, {
          value: translator.formatNumber(Math.round(check.durationMs)),
        })}
      </div>
    </li>
  );
};

const LiveChecksCard: FunctionComponent = (): ReactElement => {
  const translator: Translator = useTranslator();
  const state: CommunityOperationsHealthState =
    useCommunityOperationsHealth(true);

  const sortedChecks: Array<CommunityCheck> = useMemo(() => {
    return sortCommunityChecks(state.health?.checks || []);
  }, [state.health]);

  const renderBody: () => ReactElement = (): ReactElement => {
    if (state.isLoading) {
      return <CardListSkeleton count={3} lines={2} />;
    }

    if (!state.health) {
      return (
        <ErrorMessage
          message={state.error}
          whatFailed={translator.translateText(
            CommunityOperationsCopy.checksNotLoaded,
          )}
          onRefreshClick={state.reload}
        />
      );
    }

    return (
      <div>
        {state.error ? (
          // A refresh that failed over an answer still on screen.
          <Alert
            type={AlertType.DANGER}
            strongTitle={CommunityOperationsCopy.checksNotLoaded}
            title={state.error}
            className="mb-4"
          />
        ) : (
          <></>
        )}

        {sortedChecks.length === 0 ? (
          <p className="py-6 text-center text-sm text-gray-500">
            {translator.translateText(CommunityOperationsCopy.noChecks)}
          </p>
        ) : (
          <>
            <ChecksSummary
              checks={sortedChecks}
              generatedAt={state.health.generatedAt}
            />
            <ul className="mt-4 divide-y divide-gray-200 rounded-lg border border-gray-200 bg-white">
              {sortedChecks.map((check: CommunityCheck): ReactElement => {
                return <CheckRow key={check.id} check={check} />;
              })}
            </ul>
          </>
        )}
      </div>
    );
  };

  return (
    <Card
      title={CommunityOperationsCopy.checksCardTitle}
      description={CommunityOperationsCopy.checksCardDescription}
      buttons={[
        {
          title: "Refresh",
          icon: IconProp.Refresh,
          buttonStyle: ButtonStyleType.OUTLINE,
          isLoading: state.isRefreshing && !state.isLoading,
          disabled: state.isRefreshing,
          onClick: state.reload,
        },
      ]}
    >
      <div data-testid={LIVE_CHECKS_TEST_ID} aria-busy={state.isRefreshing}>
        {renderBody()}
      </div>
    </Card>
  );
};

/*
 * OneUptime Health > Operations > Live Checks: the self-hosted Community
 * installation's service checks (GET /community-operations/health), run
 * when the page opens and on Refresh. What is down comes first. On an
 * Enterprise or Cloud server the menu does not list it and the page says
 * where to look instead (OperationsUnavailable).
 */
const HealthLiveChecks: FunctionComponent = (): ReactElement => {
  return (
    <HealthPage
      title={CommunityOperationsCopy.liveChecksTitle}
      currentRoute={RouteMap[PageMap.HEALTH_LIVE_CHECKS] as Route}
    >
      {isCommunityOperationsAvailable() ? (
        <LiveChecksCard />
      ) : (
        <OperationsUnavailable />
      )}
    </HealthPage>
  );
};

export default HealthLiveChecks;
