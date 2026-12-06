import PageMap from "../../Utils/PageMap";
import RouteMap from "../../Utils/RouteMap";
import HealthPage from "./HealthPage";
import {
  CommunityComplianceFailure,
  CommunityComplianceMember,
  CommunityTeamCompliance,
  isCommunityUuid,
  isKnownComplianceReason,
  mergeComplianceMembers,
} from "./CommunityGovernanceAnswer";
import {
  fetchCommunityTeamCompliance,
  isFeatureOff,
} from "./CommunityGovernanceApi";
import {
  COMMUNITY_COMPLIANCE_REASON_TEXT,
  CommunityGovernanceCopy,
  TEAM_COMPLIANCE_RESULT_TEST_ID,
  TEAM_COMPLIANCE_TEST_ID,
} from "./CommunityGovernanceCopy";
import { isCommunityOperationsAvailable } from "./CommunityOperationsAvailability";
import { CommunityOperationsCopy } from "./CommunityOperationsCopy";
import GovernanceField, { governanceDescriptionId } from "./GovernanceField";
import { formatHealthDateTime } from "./HealthTime";
import OperationsUnavailable from "./OperationsUnavailable";
import Route from "Common/Types/API/Route";
import IconProp from "Common/Types/Icon/IconProp";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import Button, { ButtonStyleType } from "Common/UI/Components/Button/Button";
import Card from "Common/UI/Components/Card/Card";
import CardListSkeleton from "Common/UI/Components/Skeleton/CardListSkeleton";
import Input from "Common/UI/Components/Input/Input";
import Pill from "Common/UI/Components/Pill/Pill";
import { PillTone } from "Common/UI/Components/Pill/PillTone";
import API from "Common/UI/Utils/API/API";
import { Translator } from "Common/UI/Utils/TranslateTemplate";
import useTranslator from "Common/UI/Utils/UseTranslator";
import React, {
  FunctionComponent,
  ReactElement,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

const TEAM_ID_INPUT_ID: string = "community-compliance-team-id";

/*
 * Why a member fails a rule, in the reader's language; a reason this build
 * does not know is shown as the server wrote it.
 */
export const complianceReasonText: (
  reason: string,
  translator: Translator,
) => string = (reason: string, translator: Translator): string => {
  return isKnownComplianceReason(reason)
    ? translator.translateText(COMMUNITY_COMPLIANCE_REASON_TEXT[reason]) ||
        COMMUNITY_COMPLIANCE_REASON_TEXT[reason]
    : reason;
};

interface FailureLineProps {
  failure: CommunityComplianceFailure;
}

const FailureLine: FunctionComponent<FailureLineProps> = (
  props: FailureLineProps,
): ReactElement => {
  const translator: Translator = useTranslator();
  const details: Array<string> = [
    translator.translateTemplate(CommunityGovernanceCopy.ruleDetail, {
      value: props.failure.rule,
    }),
  ];

  if (props.failure.channel) {
    details.push(
      translator.translateTemplate(CommunityGovernanceCopy.channelDetail, {
        value: props.failure.channel,
      }),
    );
  }

  if (props.failure.severityId) {
    details.push(
      translator.translateTemplate(CommunityGovernanceCopy.severityDetail, {
        value: props.failure.severityId,
      }),
    );
  }

  return (
    <li className="min-w-0">
      <p dir="auto" className="break-words text-sm text-gray-800">
        {complianceReasonText(props.failure.reason, translator)}
      </p>
      <p className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-xs text-gray-500">
        {details.map((detail: string, index: number): ReactElement => {
          return (
            <span key={index} dir="auto" className="break-all">
              {detail}
            </span>
          );
        })}
      </p>
    </li>
  );
};

interface MemberRowProps {
  member: CommunityComplianceMember;
}

const MemberRow: FunctionComponent<MemberRowProps> = (
  props: MemberRowProps,
): ReactElement => {
  const { member } = props;

  return (
    <li
      className="flex flex-col gap-3 py-4 sm:flex-row sm:items-start sm:justify-between"
      data-testid={`community-compliance-member-${member.userId}`}
    >
      <div className="min-w-0 flex-1">
        {/* The member's name and id, as the server wrote them. */}
        <p dir="auto" className="break-words text-sm font-medium text-gray-900">
          {member.name || member.userId}
        </p>
        {member.name ? (
          <p className="mt-0.5 break-all font-mono text-xs text-gray-500">
            {member.userId}
          </p>
        ) : (
          <></>
        )}
        {member.failures.length > 0 ? (
          <ul className="mt-3 space-y-2 border-s-2 border-red-200 ps-3">
            {member.failures.map(
              (
                failure: CommunityComplianceFailure,
                index: number,
              ): ReactElement => {
                return <FailureLine key={index} failure={failure} />;
              },
            )}
          </ul>
        ) : (
          <></>
        )}
      </div>
      <div className="flex-shrink-0">
        {member.isCompliant ? (
          <Pill
            text={CommunityGovernanceCopy.compliant}
            tone={PillTone.Success}
          />
        ) : (
          <Pill
            text={CommunityGovernanceCopy.notCompliant}
            tone={PillTone.Danger}
          />
        )}
      </div>
    </li>
  );
};

interface ReadFailure {
  message: string;
  isOff: boolean;
}

const TeamComplianceConsole: FunctionComponent = (): ReactElement => {
  const translator: Translator = useTranslator();
  const [teamId, setTeamId] = useState<string>("");
  const [teamIdError, setTeamIdError] = useState<string>("");
  const [report, setReport] = useState<CommunityTeamCompliance | null>(null);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [isChecking, setIsChecking] = useState<boolean>(false);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [moreError, setMoreError] = useState<string>("");
  // Only the newest read's answer is drawn.
  const latestRead: React.MutableRefObject<number> = useRef<number>(0);

  useEffect(() => {
    return () => {
      latestRead.current += 1;
    };
  }, []);

  const check: () => void = useCallback((): void => {
    const id: string = teamId.trim();

    if (!isCommunityUuid(id)) {
      setTeamIdError(
        translator.translateText(CommunityGovernanceCopy.invalidId) ||
          CommunityGovernanceCopy.invalidId,
      );
      return;
    }

    setTeamIdError("");
    const readNumber: number = latestRead.current + 1;
    latestRead.current = readNumber;
    setIsChecking(true);
    setIsLoadingMore(false);
    setFailure(null);
    setMoreError("");

    fetchCommunityTeamCompliance(id.toLowerCase(), 0)
      .then((answer: CommunityTeamCompliance) => {
        if (latestRead.current === readNumber) {
          setReport(answer);
        }
      })
      .catch((err: unknown) => {
        if (latestRead.current === readNumber) {
          setReport(null);
          setFailure({
            message: API.getFriendlyMessage(err),
            isOff: isFeatureOff(err),
          });
        }
      })
      .finally(() => {
        if (latestRead.current === readNumber) {
          setIsChecking(false);
        }
      });
  }, [teamId, translator]);

  const loadMore: () => void = (): void => {
    if (!report || report.nextOffset === null) {
      return;
    }

    const shown: CommunityTeamCompliance = report;
    const offset: number = report.nextOffset;
    const readNumber: number = latestRead.current + 1;
    latestRead.current = readNumber;
    setIsLoadingMore(true);
    setMoreError("");

    fetchCommunityTeamCompliance(shown.teamId, offset)
      .then((answer: CommunityTeamCompliance) => {
        if (latestRead.current === readNumber) {
          setReport({
            ...answer,
            teamName: answer.teamName || shown.teamName,
            members: mergeComplianceMembers(shown.members, answer.members),
          });
        }
      })
      .catch((err: unknown) => {
        if (latestRead.current === readNumber) {
          setMoreError(API.getFriendlyMessage(err));
        }
      })
      .finally(() => {
        if (latestRead.current === readNumber) {
          setIsLoadingMore(false);
        }
      });
  };

  const renderReport: (shown: CommunityTeamCompliance) => ReactElement = (
    shown: CommunityTeamCompliance,
  ): ReactElement => {
    const compliantCount: number = shown.members.filter(
      (member: CommunityComplianceMember): boolean => {
        return member.isCompliant;
      },
    ).length;
    // Who needs attention first, each group in the server's order.
    const members: Array<CommunityComplianceMember> = [
      ...shown.members.filter((member: CommunityComplianceMember) => {
        return !member.isCompliant;
      }),
      ...shown.members.filter((member: CommunityComplianceMember) => {
        return member.isCompliant;
      }),
    ];

    return (
      <div>
        <div
          role="status"
          className="flex flex-col gap-1 text-xs text-gray-600 sm:flex-row sm:flex-wrap sm:gap-x-4"
        >
          <span>
            {translator.translateTemplate(
              CommunityGovernanceCopy.notCompliantCount,
              {
                count: translator.formatNumber(
                  shown.members.length - compliantCount,
                ),
              },
            )}
          </span>
          <span>
            {translator.translateTemplate(
              CommunityGovernanceCopy.compliantCount,
              { count: translator.formatNumber(compliantCount) },
            )}
          </span>
          {shown.evaluatedAt ? (
            <span>
              {translator.translateTemplate(CommunityOperationsCopy.checkedAt, {
                time: formatHealthDateTime(shown.evaluatedAt),
              })}
            </span>
          ) : (
            <></>
          )}
        </div>

        {members.length === 0 ? (
          <p className="py-6 text-center text-sm text-gray-500">
            {translator.translateText(CommunityGovernanceCopy.noMembers)}
          </p>
        ) : (
          <ul className="mt-2 divide-y divide-gray-100">
            {members.map((member: CommunityComplianceMember): ReactElement => {
              return <MemberRow key={member.userId} member={member} />;
            })}
          </ul>
        )}

        {moreError ? (
          <Alert
            type={AlertType.DANGER}
            strongTitle={CommunityGovernanceCopy.complianceNotLoaded}
            title={moreError}
            className="mt-3"
          />
        ) : (
          <></>
        )}

        {shown.nextOffset !== null ? (
          <div className="mt-4 flex justify-center">
            <Button
              title={CommunityGovernanceCopy.loadMoreMembers}
              buttonStyle={ButtonStyleType.OUTLINE}
              isLoading={isLoadingMore}
              disabled={isLoadingMore}
              dataTestId="community-compliance-load-more"
              onClick={loadMore}
            />
          </div>
        ) : (
          <></>
        )}
      </div>
    );
  };

  const renderResult: () => ReactElement = (): ReactElement => {
    if (failure) {
      return failure.isOff ? (
        <Alert
          type={AlertType.INFO}
          strongTitle={CommunityGovernanceCopy.nothingToShow}
          title={failure.message}
        />
      ) : (
        <Alert
          type={AlertType.DANGER}
          strongTitle={CommunityGovernanceCopy.complianceNotLoaded}
          title={failure.message}
        />
      );
    }

    if (!report) {
      return <CardListSkeleton count={3} lines={2} />;
    }

    return renderReport(report);
  };

  const hasResultArea: boolean = Boolean(report || failure || isChecking);

  return (
    <div data-testid={TEAM_COMPLIANCE_TEST_ID}>
      <Card
        title={CommunityGovernanceCopy.complianceCardTitle}
        description={CommunityGovernanceCopy.complianceCardDescription}
      >
        <div className="flex flex-col gap-4 md:flex-row md:items-end">
          <GovernanceField
            title={CommunityGovernanceCopy.teamIdLabel}
            inputId={TEAM_ID_INPUT_ID}
            description={CommunityGovernanceCopy.teamIdDescription}
            required={true}
            className="flex-1"
          >
            <Input
              id={TEAM_ID_INPUT_ID}
              value={teamId}
              error={teamIdError || undefined}
              readsLeftToRight={true}
              disableSpellCheck={true}
              ariaDescribedby={governanceDescriptionId(TEAM_ID_INPUT_ID)}
              dataTestId={TEAM_ID_INPUT_ID}
              onChange={(value: string) => {
                setTeamId(value);
                setTeamIdError("");
              }}
              onEnterPress={check}
            />
          </GovernanceField>
          <div className={teamIdError ? "md:mb-8" : "md:mb-1"}>
            <Button
              title={CommunityGovernanceCopy.checkTeam}
              icon={IconProp.ShieldCheck}
              buttonStyle={ButtonStyleType.PRIMARY}
              isLoading={isChecking}
              disabled={isChecking}
              dataTestId="community-compliance-check"
              onClick={check}
            />
          </div>
        </div>
      </Card>

      {hasResultArea ? (
        <Card
          title={CommunityGovernanceCopy.complianceResultTitle}
          description={
            report?.teamName ? (
              // The team's own name, drawn as the server wrote it.
              <span dir="auto">{report.teamName}</span>
            ) : undefined
          }
        >
          <div
            data-testid={TEAM_COMPLIANCE_RESULT_TEST_ID}
            aria-busy={isChecking}
            className={isChecking && report ? "opacity-60" : ""}
          >
            {renderResult()}
          </div>
        </Card>
      ) : (
        <></>
      )}
    </div>
  );
};

/*
 * OneUptime Health > Governance > Team Compliance: which members of one
 * team meet the on-call compliance policy a self-hosted Community
 * installation defines in its configuration
 * (GET /community-operations/team-compliance/:teamId), members who need
 * attention first, a hundred at a time. A team with no policy, or an
 * installation with none, is said calmly with the server's words. On an
 * Enterprise or Cloud server the page says where to look instead.
 */
const HealthTeamCompliance: FunctionComponent = (): ReactElement => {
  return (
    <HealthPage
      title={CommunityGovernanceCopy.teamComplianceTitle}
      currentRoute={RouteMap[PageMap.HEALTH_TEAM_COMPLIANCE] as Route}
    >
      {isCommunityOperationsAvailable() ? (
        <TeamComplianceConsole />
      ) : (
        <OperationsUnavailable
          description={CommunityGovernanceCopy.unavailableDescription}
        />
      )}
    </HealthPage>
  );
};

export default HealthTeamCompliance;
