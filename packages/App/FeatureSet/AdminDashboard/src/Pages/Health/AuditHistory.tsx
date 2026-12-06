import PageMap from "../../Utils/PageMap";
import RouteMap from "../../Utils/RouteMap";
import HealthPage from "./HealthPage";
import {
  COMMUNITY_AUDIT_MAX_LIMIT,
  COMMUNITY_AUDIT_RANGES,
  CommunityAuditField,
  CommunityAuditFilterCheck,
  CommunityAuditFilterInput,
  CommunityAuditProblem,
  CommunityAuditRange,
  EMPTY_COMMUNITY_AUDIT_FILTER,
  checkCommunityAuditFilter,
  communityAuditCsvFileName,
} from "./CommunityGovernanceAnswer";
import { fetchCommunityAudit, isFeatureOff } from "./CommunityGovernanceApi";
import {
  AUDIT_HISTORY_TEST_ID,
  AUDIT_RESULT_TEST_ID,
  COMMUNITY_AUDIT_PROBLEM_TEXT,
  COMMUNITY_AUDIT_RANGE_TEXT,
  CommunityGovernanceCopy,
} from "./CommunityGovernanceCopy";
import {
  CommunityTableResult,
  buildCommunityQueryCsv,
} from "./CommunityOperationsAnswer";
import { isCommunityOperationsAvailable } from "./CommunityOperationsAvailability";
import { CommunityOperationsCopy } from "./CommunityOperationsCopy";
import CommunityResultTable, { downloadCsvText } from "./CommunityResultTable";
import GovernanceField, { governanceDescriptionId } from "./GovernanceField";
import OperationsUnavailable from "./OperationsUnavailable";
import Route from "Common/Types/API/Route";
import IconProp from "Common/Types/Icon/IconProp";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import Button, { ButtonStyleType } from "Common/UI/Components/Button/Button";
import Card from "Common/UI/Components/Card/Card";
import TableSkeleton from "Common/UI/Components/Skeleton/TableSkeleton";
import Dropdown, {
  DropdownOption,
  DropdownValue,
} from "Common/UI/Components/Dropdown/Dropdown";
import FoldedSection from "Common/UI/Components/FoldedSection/FoldedSection";
import {
  FoldedSectionItem,
  foldedSectionItem,
} from "Common/UI/Components/FoldedSection/FoldedSectionItem";
import { MORE_FIELDS_SECTION_TITLE } from "Common/UI/Components/FoldedSection/FoldedSectionTitles";
import Input, { InputType } from "Common/UI/Components/Input/Input";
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

// The filters folded under More fields: what most searches never narrow.
const FOLDED_FIELDS: ReadonlyArray<CommunityAuditField> = [
  "projectId",
  "userId",
  "resourceId",
  "limit",
];

const FIELD_TITLE: Readonly<Record<CommunityAuditField, string>> = {
  start: CommunityGovernanceCopy.fromLabel,
  end: CommunityGovernanceCopy.toLabel,
  action: CommunityGovernanceCopy.actionLabel,
  projectId: CommunityGovernanceCopy.projectIdLabel,
  userId: CommunityGovernanceCopy.userIdLabel,
  resourceId: CommunityGovernanceCopy.resourceIdLabel,
  limit: CommunityGovernanceCopy.limitLabel,
};

const inputIdOf: (field: CommunityAuditField) => string = (
  field: CommunityAuditField,
): string => {
  return `community-audit-${field}`;
};

// What a field says is wrong with it, in the reader's language.
export const auditProblemText: (
  problem: CommunityAuditProblem,
  translator: Translator,
) => string = (
  problem: CommunityAuditProblem,
  translator: Translator,
): string => {
  if (problem === "limitInvalid") {
    return translator.translateTemplate(CommunityGovernanceCopy.limitRange, {
      max: translator.formatNumber(COMMUNITY_AUDIT_MAX_LIMIT),
    });
  }

  if (problem === "actionTooLong") {
    return translator.translateTemplate(CommunityGovernanceCopy.tooLong, {
      max: translator.formatNumber(64),
    });
  }

  const text: string = COMMUNITY_AUDIT_PROBLEM_TEXT[problem];

  return translator.translateText(text) || text;
};

interface ReadFailure {
  message: string;
  isOff: boolean;
}

const AuditHistoryConsole: FunctionComponent = (): ReactElement => {
  const translator: Translator = useTranslator();
  const [filter, setFilter] = useState<CommunityAuditFilterInput>(
    EMPTY_COMMUNITY_AUDIT_FILTER,
  );
  const [problems, setProblems] = useState<
    CommunityAuditFilterCheck["problems"]
  >({});
  const [isMoreCollapsed, setIsMoreCollapsed] = useState<boolean>(true);
  const [result, setResult] = useState<CommunityTableResult | null>(null);
  const [failure, setFailure] = useState<ReadFailure | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [readAt, setReadAt] = useState<Date>(new Date());
  // Only the newest search's answer is drawn.
  const latestRead: React.MutableRefObject<number> = useRef<number>(0);

  const search: (input: CommunityAuditFilterInput) => void = useCallback(
    (input: CommunityAuditFilterInput): void => {
      const now: Date = new Date();
      const check: CommunityAuditFilterCheck = checkCommunityAuditFilter(
        input,
        now,
      );

      setProblems(check.problems);

      if (!check.params) {
        // A problem inside the fold opens it, so the admin sees why.
        if (
          FOLDED_FIELDS.some((field: CommunityAuditField): boolean => {
            return Boolean(check.problems[field]);
          })
        ) {
          setIsMoreCollapsed(false);
        }

        return;
      }

      const readNumber: number = latestRead.current + 1;
      latestRead.current = readNumber;
      setIsLoading(true);
      setFailure(null);

      fetchCommunityAudit(check.params)
        .then((answer: CommunityTableResult) => {
          if (latestRead.current === readNumber) {
            setResult(answer);
            setReadAt(now);
          }
        })
        .catch((err: unknown) => {
          if (latestRead.current === readNumber) {
            setResult(null);
            setFailure({
              message: API.getFriendlyMessage(err),
              isOff: isFeatureOff(err),
            });
          }
        })
        .finally(() => {
          if (latestRead.current === readNumber) {
            setIsLoading(false);
          }
        });
    },
    [],
  );

  // The last day's entries, as the page opens: what is usually asked.
  useEffect(() => {
    search(EMPTY_COMMUNITY_AUDIT_FILTER);

    return () => {
      latestRead.current += 1;
    };
  }, [search]);

  const update: (
    field: keyof CommunityAuditFilterInput,
    value: string,
  ) => void = (field: keyof CommunityAuditFilterInput, value: string): void => {
    setFilter((previous: CommunityAuditFilterInput) => {
      return { ...previous, [field]: value };
    });

    // A field's problem goes once it is edited; a new range drops both times'.
    const cleared: Array<CommunityAuditField> =
      field === "range" ? ["start", "end"] : [field];

    setProblems((previous: CommunityAuditFilterCheck["problems"]) => {
      const next: CommunityAuditFilterCheck["problems"] = { ...previous };
      for (const one of cleared) {
        delete next[one];
      }
      return next;
    });
  };

  const errorOf: (field: CommunityAuditField) => string | undefined = (
    field: CommunityAuditField,
  ): string | undefined => {
    const problem: CommunityAuditProblem | undefined = problems[field];

    return problem ? auditProblemText(problem, translator) : undefined;
  };

  const textField: (
    field: CommunityAuditField,
    options?: {
      description?: string | undefined;
      type?: InputType | undefined;
      readsLeftToRight?: boolean | undefined;
      required?: boolean | undefined;
    },
  ) => ReactElement = (
    field: CommunityAuditField,
    options?: {
      description?: string | undefined;
      type?: InputType | undefined;
      readsLeftToRight?: boolean | undefined;
      required?: boolean | undefined;
    },
  ): ReactElement => {
    return (
      <GovernanceField
        title={FIELD_TITLE[field]}
        inputId={inputIdOf(field)}
        description={options?.description}
        required={options?.required}
      >
        <Input
          id={inputIdOf(field)}
          type={options?.type || InputType.TEXT}
          value={filter[field]}
          error={errorOf(field)}
          readsLeftToRight={options?.readsLeftToRight}
          disableSpellCheck={true}
          ariaDescribedby={
            options?.description
              ? governanceDescriptionId(inputIdOf(field))
              : undefined
          }
          dataTestId={inputIdOf(field)}
          onChange={(value: string) => {
            update(field, value);
          }}
          onEnterPress={() => {
            search(filter);
          }}
        />
      </GovernanceField>
    );
  };

  const rangeOptions: Array<DropdownOption> = COMMUNITY_AUDIT_RANGES.map(
    (range: CommunityAuditRange): DropdownOption => {
      return { value: range, label: COMMUNITY_AUDIT_RANGE_TEXT[range] };
    },
  );

  const foldedItems: Array<FoldedSectionItem> = FOLDED_FIELDS.map(
    (field: CommunityAuditField): FoldedSectionItem => {
      const value: string = filter[field].trim();

      return foldedSectionItem(FIELD_TITLE[field], {
        key: field,
        isSet: Boolean(value),
        // An ID is long: the fold says it is set, the field says what.
        value: field === "limit" ? value : undefined,
      });
    },
  );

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
          strongTitle={CommunityGovernanceCopy.auditNotLoaded}
          title={failure.message}
        />
      );
    }

    if (!result) {
      return <TableSkeleton rows={6} columns={5} />;
    }

    return (
      <div>
        <p role="status" className="mb-3 text-xs text-gray-600">
          {translator.translateTemplate(CommunityOperationsCopy.rowCount, {
            count: translator.formatNumber(result.rows.length),
          })}
        </p>
        {result.truncated ? (
          <Alert
            type={AlertType.WARNING}
            title={CommunityGovernanceCopy.auditTruncated}
            className="mb-3"
          />
        ) : (
          <></>
        )}
        <CommunityResultTable
          result={result}
          emptyText={CommunityGovernanceCopy.auditNoRows}
        />
      </div>
    );
  };

  return (
    <div data-testid={AUDIT_HISTORY_TEST_ID}>
      <Card
        title={CommunityGovernanceCopy.auditCardTitle}
        description={CommunityGovernanceCopy.auditCardDescription}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <GovernanceField
              title={CommunityGovernanceCopy.rangeLabel}
              inputId="community-audit-range"
              required={true}
            >
              <Dropdown
                inputId="community-audit-range"
                options={rangeOptions}
                value={rangeOptions.find((option: DropdownOption): boolean => {
                  return option.value === filter.range;
                })}
                isClearable={false}
                dataTestId="community-audit-range"
                onChange={(
                  value: DropdownValue | Array<DropdownValue> | null,
                ) => {
                  if (
                    typeof value === "string" &&
                    (COMMUNITY_AUDIT_RANGES as ReadonlyArray<string>).includes(
                      value,
                    )
                  ) {
                    update("range", value);
                  }
                }}
              />
            </GovernanceField>
            {textField("action", {
              description: CommunityGovernanceCopy.actionDescription,
            })}
            {filter.range === "custom" ? (
              textField("start", {
                type: InputType.DATETIME_LOCAL,
                required: true,
              })
            ) : (
              <></>
            )}
            {filter.range === "custom" ? (
              textField("end", {
                type: InputType.DATETIME_LOCAL,
                required: true,
              })
            ) : (
              <></>
            )}
          </div>

          <FoldedSection
            title={MORE_FIELDS_SECTION_TITLE}
            items={foldedItems}
            isCollapsed={isMoreCollapsed}
            onToggle={setIsMoreCollapsed}
            dataTestId="community-audit-more-fields"
          >
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {textField("projectId", { readsLeftToRight: true })}
              {textField("userId", { readsLeftToRight: true })}
              {textField("resourceId", { readsLeftToRight: true })}
              {textField("limit", {
                description: CommunityGovernanceCopy.limitDescription,
                readsLeftToRight: true,
              })}
            </div>
          </FoldedSection>

          <div className="flex justify-end">
            <Button
              title={CommunityGovernanceCopy.searchAudit}
              icon={IconProp.Search}
              buttonStyle={ButtonStyleType.PRIMARY}
              isLoading={isLoading}
              disabled={isLoading}
              dataTestId="community-audit-search"
              onClick={() => {
                search(filter);
              }}
            />
          </div>
        </div>
      </Card>

      <Card
        title={CommunityGovernanceCopy.auditResultTitle}
        buttons={
          result && result.rows.length > 0 && !isLoading && !failure
            ? [
                {
                  title: CommunityOperationsCopy.downloadCsv,
                  icon: IconProp.Download,
                  buttonStyle: ButtonStyleType.OUTLINE,
                  onClick: () => {
                    downloadCsvText(
                      buildCommunityQueryCsv(result),
                      communityAuditCsvFileName(readAt),
                    );
                  },
                },
              ]
            : undefined
        }
      >
        <div
          data-testid={AUDIT_RESULT_TEST_ID}
          aria-busy={isLoading}
          className={isLoading && result ? "opacity-60" : ""}
        >
          {renderResult()}
        </div>
      </Card>
    </div>
  );
};

/*
 * OneUptime Health > Governance > Audit History: who changed what on a
 * self-hosted Community installation (GET /community-operations/audit),
 * newest first, filtered by time range and, folded under More fields, by
 * project, user, resource and row limit. The table downloads as CSV,
 * written by the same helper the diagnostics use, which keeps a cell a
 * spreadsheet would run as a formula from running. On an Enterprise or
 * Cloud server the page says where to look instead.
 */
const HealthAuditHistory: FunctionComponent = (): ReactElement => {
  return (
    <HealthPage
      title={CommunityGovernanceCopy.auditHistoryTitle}
      currentRoute={RouteMap[PageMap.HEALTH_AUDIT_HISTORY] as Route}
    >
      {isCommunityOperationsAvailable() ? (
        <AuditHistoryConsole />
      ) : (
        <OperationsUnavailable
          description={CommunityGovernanceCopy.unavailableDescription}
        />
      )}
    </HealthPage>
  );
};

export default HealthAuditHistory;
