import PageMap from "../../Utils/PageMap";
import RouteMap from "../../Utils/RouteMap";
import HealthPage from "./HealthPage";
import {
  CommunityDiagnosticQuery,
  CommunityQueryResult,
  buildCommunityQueryCsv,
  communityQueryCsvFileName,
} from "./CommunityOperationsAnswer";
import { runCommunityDiagnosticQuery } from "./CommunityOperationsApi";
import { isCommunityOperationsAvailable } from "./CommunityOperationsAvailability";
import {
  CommunityOperationsCopy,
  DIAGNOSTIC_QUERIES_TEST_ID,
  DIAGNOSTIC_RESULT_TEST_ID,
} from "./CommunityOperationsCopy";
import CommunityResultTable, { downloadCsvText } from "./CommunityResultTable";
import DatabaseQueryCard from "./DatabaseQueryCard";
import OperationsUnavailable from "./OperationsUnavailable";
import useCommunityOperationsHealth, {
  CommunityOperationsHealthState,
} from "./useCommunityOperationsHealth";
import Route from "Common/Types/API/Route";
import IconProp from "Common/Types/Icon/IconProp";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import Button, { ButtonStyleType } from "Common/UI/Components/Button/Button";
import Card from "Common/UI/Components/Card/Card";
import CardListSkeleton from "Common/UI/Components/Skeleton/CardListSkeleton";
import TableSkeleton from "Common/UI/Components/Skeleton/TableSkeleton";
import ErrorMessage from "Common/UI/Components/ErrorMessage/ErrorMessage";
import API from "Common/UI/Utils/API/API";
import { Translator } from "Common/UI/Utils/TranslateTemplate";
import useTranslator from "Common/UI/Utils/UseTranslator";
import React, {
  FunctionComponent,
  ReactElement,
  useCallback,
  useRef,
  useState,
} from "react";

/*
 * The diagnostic that is picked: the one the admin chose while the server
 * still lists it, else the first listed. Worked out from state rather than
 * kept in sync by an effect.
 */
export const pickDiagnosticId: (
  queries: ReadonlyArray<CommunityDiagnosticQuery>,
  chosenId: string,
) => string = (
  queries: ReadonlyArray<CommunityDiagnosticQuery>,
  chosenId: string,
): string => {
  if (
    queries.some((query: CommunityDiagnosticQuery): boolean => {
      return query.id === chosenId;
    })
  ) {
    return chosenId;
  }

  return queries[0]?.id || "";
};

interface DiagnosticChoiceProps {
  query: CommunityDiagnosticQuery;
  isSelected: boolean;
  onSelect: (id: string) => void;
}

const DiagnosticChoice: FunctionComponent<DiagnosticChoiceProps> = (
  props: DiagnosticChoiceProps,
): ReactElement => {
  const inputId: string = `community-diagnostic-${props.query.id}`;

  return (
    <label
      htmlFor={inputId}
      className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors focus-within:ring-2 focus-within:ring-indigo-500 focus-within:ring-offset-1 ${
        props.isSelected
          ? "border-indigo-500 bg-indigo-50"
          : "border-gray-200 bg-white hover:border-gray-300"
      }`}
    >
      <input
        id={inputId}
        type="radio"
        name="community-diagnostic"
        value={props.query.id}
        checked={props.isSelected}
        onChange={() => {
          props.onSelect(props.query.id);
        }}
        className="mt-0.5 h-4 w-4 flex-shrink-0 border-gray-300 text-indigo-600 focus:ring-0"
      />
      {/* The server's own words for its diagnostic, drawn as they came. */}
      <span className="min-w-0">
        <span
          dir="auto"
          className="block break-words text-sm font-medium text-gray-900"
        >
          {props.query.label}
        </span>
        {props.query.description ? (
          <span
            dir="auto"
            className="mt-0.5 block break-words text-xs text-gray-600"
          >
            {props.query.description}
          </span>
        ) : (
          <></>
        )}
      </span>
    </label>
  );
};

const DiagnosticQueriesConsole: FunctionComponent = (): ReactElement => {
  const translator: Translator = useTranslator();
  const state: CommunityOperationsHealthState =
    useCommunityOperationsHealth(true);
  const queries: Array<CommunityDiagnosticQuery> = state.health?.queries || [];

  const [chosenId, setChosenId] = useState<string>("");
  const [result, setResult] = useState<CommunityQueryResult | null>(null);
  const [runError, setRunError] = useState<string>("");
  const [isRunning, setIsRunning] = useState<boolean>(false);
  // Only the newest run's answer is drawn.
  const latestRun: React.MutableRefObject<number> = useRef<number>(0);

  const selectedId: string = pickDiagnosticId(queries, chosenId);
  const resultQuery: CommunityDiagnosticQuery | undefined = result
    ? queries.find((query: CommunityDiagnosticQuery): boolean => {
        return query.id === result.id;
      })
    : undefined;

  const run: (id: string) => void = useCallback((id: string): void => {
    if (!id) {
      return;
    }

    const runNumber: number = latestRun.current + 1;
    latestRun.current = runNumber;
    setIsRunning(true);
    setRunError("");

    runCommunityDiagnosticQuery(id)
      .then((answer: CommunityQueryResult) => {
        if (latestRun.current === runNumber) {
          setResult(answer);
        }
      })
      .catch((err: unknown) => {
        if (latestRun.current === runNumber) {
          setResult(null);
          setRunError(API.getFriendlyMessage(err));
        }
      })
      .finally(() => {
        if (latestRun.current === runNumber) {
          setIsRunning(false);
        }
      });
  }, []);

  const renderChoices: () => ReactElement = (): ReactElement => {
    if (state.isLoading) {
      return (
        <CardListSkeleton
          count={4}
          lines={2}
          gridClassName="grid grid-cols-1 gap-2 md:grid-cols-2"
        />
      );
    }

    if (!state.health) {
      return (
        <ErrorMessage
          message={state.error}
          whatFailed={translator.translateText(
            CommunityOperationsCopy.queriesNotLoaded,
          )}
          onRefreshClick={state.reload}
        />
      );
    }

    if (queries.length === 0) {
      return (
        <p className="py-6 text-center text-sm text-gray-500">
          {translator.translateText(CommunityOperationsCopy.noQueries)}
        </p>
      );
    }

    return (
      <div>
        <fieldset>
          <legend className="sr-only">
            {translator.translateText(CommunityOperationsCopy.queriesLegend)}
          </legend>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {queries.map((query: CommunityDiagnosticQuery): ReactElement => {
              return (
                <DiagnosticChoice
                  key={query.id}
                  query={query}
                  isSelected={query.id === selectedId}
                  onSelect={setChosenId}
                />
              );
            })}
          </div>
        </fieldset>
        <div className="mt-4 flex justify-end">
          <Button
            title={CommunityOperationsCopy.runQuery}
            icon={IconProp.Play}
            buttonStyle={ButtonStyleType.PRIMARY}
            isLoading={isRunning}
            disabled={!selectedId || isRunning}
            onClick={() => {
              run(selectedId);
            }}
          />
        </div>
      </div>
    );
  };

  const renderResult: () => ReactElement = (): ReactElement => {
    if (runError) {
      // Run Query above is the way to try again.
      return (
        <Alert
          type={AlertType.DANGER}
          strongTitle={CommunityOperationsCopy.queryNotRun}
          title={runError}
        />
      );
    }

    if (!result) {
      return <TableSkeleton rows={5} columns={3} />;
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
            title={CommunityOperationsCopy.truncated}
            className="mb-3"
          />
        ) : (
          <></>
        )}
        <CommunityResultTable
          result={result}
          emptyText={CommunityOperationsCopy.noRows}
        />
      </div>
    );
  };

  const hasResultArea: boolean = Boolean(result || runError || isRunning);

  return (
    <div data-testid={DIAGNOSTIC_QUERIES_TEST_ID}>
      <Card
        title={CommunityOperationsCopy.queriesCardTitle}
        description={CommunityOperationsCopy.queriesCardDescription}
      >
        {renderChoices()}
      </Card>

      {hasResultArea ? (
        <Card
          title={CommunityOperationsCopy.resultTitle}
          description={
            resultQuery ? (
              // The diagnostic's own name, drawn as the server wrote it.
              <span dir="auto">{resultQuery.label}</span>
            ) : undefined
          }
          buttons={
            result && result.columns.length > 0 && !isRunning
              ? [
                  {
                    title: CommunityOperationsCopy.downloadCsv,
                    icon: IconProp.Download,
                    buttonStyle: ButtonStyleType.OUTLINE,
                    onClick: () => {
                      downloadCsvText(
                        buildCommunityQueryCsv(result),
                        communityQueryCsvFileName(result.id, new Date()),
                      );
                    },
                  },
                ]
              : undefined
          }
        >
          <div
            data-testid={DIAGNOSTIC_RESULT_TEST_ID}
            aria-busy={isRunning}
            className={isRunning && result ? "opacity-60" : ""}
          >
            {renderResult()}
          </div>
        </Card>
      ) : (
        <></>
      )}

      {/*
       * Below the curated diagnostics, for what they do not cover: one
       * read-only statement or Valkey command, through the dedicated
       * read-only access the installation configures per database.
       */}
      <DatabaseQueryCard />
    </div>
  );
};

/*
 * OneUptime Health > Operations > Diagnostic Queries: the self-hosted
 * Community installation's read-only diagnostics. The server lists them
 * (GET /community-operations/health) and runs the one picked, by its id
 * only (POST /community-operations/query). Under them, DatabaseQueryCard
 * runs one read-only statement of the admin's own
 * (POST /community-operations/database-query) under the separate
 * read-only credentials the installation configures - its own route and
 * credentials, apart from the Enterprise Query Console. On an Enterprise
 * or Cloud server the page says where to look instead.
 */
const HealthDiagnosticQueries: FunctionComponent = (): ReactElement => {
  return (
    <HealthPage
      title={CommunityOperationsCopy.diagnosticQueriesTitle}
      currentRoute={RouteMap[PageMap.HEALTH_DIAGNOSTIC_QUERIES] as Route}
    >
      {isCommunityOperationsAvailable() ? (
        <DiagnosticQueriesConsole />
      ) : (
        <OperationsUnavailable />
      )}
    </HealthPage>
  );
};

export default HealthDiagnosticQueries;
