import {
  COMMUNITY_DATABASE_ENGINES,
  COMMUNITY_STATEMENT_MAX_LENGTH,
  COMMUNITY_VALKEY_COMMANDS,
  COMMUNITY_VALKEY_KEY_MAX_LENGTH,
  CommunityDatabaseEngine,
  CommunityDatabaseQueryCheck,
  CommunityDatabaseQueryInput,
  CommunityDatabaseQueryProblem,
  checkCommunityDatabaseQuery,
  communityDatabaseQueryCsvFileName,
  communityValkeyCommandTakesKey,
} from "./CommunityGovernanceAnswer";
import {
  isFeatureOff,
  runCommunityDatabaseQuery,
} from "./CommunityGovernanceApi";
import {
  COMMUNITY_DATABASE_ENGINE_TEXT,
  COMMUNITY_DATABASE_QUERY_PROBLEM_TEXT,
  CommunityGovernanceCopy,
  DATABASE_QUERY_RESULT_TEST_ID,
  DATABASE_QUERY_TEST_ID,
} from "./CommunityGovernanceCopy";
import {
  CommunityTableResult,
  buildCommunityQueryCsv,
} from "./CommunityOperationsAnswer";
import { CommunityOperationsCopy } from "./CommunityOperationsCopy";
import CommunityResultTable, { downloadCsvText } from "./CommunityResultTable";
import GovernanceField, { governanceDescriptionId } from "./GovernanceField";
import IconProp from "Common/Types/Icon/IconProp";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import Button, { ButtonStyleType } from "Common/UI/Components/Button/Button";
import Card from "Common/UI/Components/Card/Card";
import Dropdown, {
  DropdownOption,
  DropdownValue,
} from "Common/UI/Components/Dropdown/Dropdown";
import Input from "Common/UI/Components/Input/Input";
import TextArea from "Common/UI/Components/TextArea/TextArea";
import API from "Common/UI/Utils/API/API";
import { Translator } from "Common/UI/Utils/TranslateTemplate";
import useTranslator from "Common/UI/Utils/UseTranslator";
import React, {
  FunctionComponent,
  ReactElement,
  useEffect,
  useRef,
  useState,
} from "react";

const ENGINE_INPUT_ID: string = "community-query-engine";
const STATEMENT_INPUT_ID: string = "community-query-statement";
const COMMAND_INPUT_ID: string = "community-query-command";
const KEY_INPUT_ID: string = "community-query-key";

// What the form says is wrong with it, in the reader's language.
export const databaseQueryProblemText: (
  problem: CommunityDatabaseQueryProblem,
  translator: Translator,
) => string = (
  problem: CommunityDatabaseQueryProblem,
  translator: Translator,
): string => {
  if (problem === "statementTooLong" || problem === "keyTooLong") {
    return translator.translateTemplate(CommunityGovernanceCopy.tooLong, {
      max: translator.formatNumber(
        problem === "statementTooLong"
          ? COMMUNITY_STATEMENT_MAX_LENGTH
          : COMMUNITY_VALKEY_KEY_MAX_LENGTH,
      ),
    });
  }

  const text: string = COMMUNITY_DATABASE_QUERY_PROBLEM_TEXT[problem];

  return translator.translateText(text) || text;
};

interface RunFailure {
  message: string;
  isOff: boolean;
}

interface RunAnswer {
  engine: CommunityDatabaseEngine;
  result: CommunityTableResult;
  ranAt: Date;
}

/*
 * Diagnostic Queries > Run a read-only query: one SELECT statement on
 * PostgreSQL or ClickHouse, or one Valkey metadata command, sent to
 * POST /community-operations/database-query. The server runs it under the
 * dedicated read-only credentials the installation configured for that
 * database, and says so - calmly, not in red - when none are set up. The
 * Valkey commands it runs are the only ones offered, and the key field
 * shows for the commands that read one.
 */
const DatabaseQueryCard: FunctionComponent = (): ReactElement => {
  const translator: Translator = useTranslator();
  const [input, setInput] = useState<CommunityDatabaseQueryInput>({
    engine: "postgres",
    statement: "",
    valkeyCommand: "PING",
    valkeyKey: "",
  });
  const [problem, setProblem] = useState<CommunityDatabaseQueryProblem | null>(
    null,
  );
  const [answer, setAnswer] = useState<RunAnswer | null>(null);
  const [failure, setFailure] = useState<RunFailure | null>(null);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  // Only the newest run's answer is drawn.
  const latestRun: React.MutableRefObject<number> = useRef<number>(0);

  useEffect(() => {
    return () => {
      latestRun.current += 1;
    };
  }, []);

  const update: (change: Partial<CommunityDatabaseQueryInput>) => void = (
    change: Partial<CommunityDatabaseQueryInput>,
  ): void => {
    setInput((previous: CommunityDatabaseQueryInput) => {
      return { ...previous, ...change };
    });
    setProblem(null);
  };

  const run: () => void = (): void => {
    const check: CommunityDatabaseQueryCheck =
      checkCommunityDatabaseQuery(input);

    setProblem(check.problem);

    if (!check.body) {
      return;
    }

    const engine: CommunityDatabaseEngine = input.engine;
    const runNumber: number = latestRun.current + 1;
    latestRun.current = runNumber;
    setIsRunning(true);
    setFailure(null);

    runCommunityDatabaseQuery(check.body)
      .then((result: CommunityTableResult) => {
        if (latestRun.current === runNumber) {
          setAnswer({ engine, result, ranAt: new Date() });
        }
      })
      .catch((err: unknown) => {
        if (latestRun.current === runNumber) {
          setAnswer(null);
          setFailure({
            message: API.getFriendlyMessage(err),
            isOff: isFeatureOff(err),
          });
        }
      })
      .finally(() => {
        if (latestRun.current === runNumber) {
          setIsRunning(false);
        }
      });
  };

  const engineOptions: Array<DropdownOption> = COMMUNITY_DATABASE_ENGINES.map(
    (engine: CommunityDatabaseEngine): DropdownOption => {
      return { value: engine, label: COMMUNITY_DATABASE_ENGINE_TEXT[engine] };
    },
  );

  // A command's name is the same in every language: drawn as written.
  const commandOptions: Array<DropdownOption> = COMMUNITY_VALKEY_COMMANDS.map(
    (command: string): DropdownOption => {
      return { value: command, label: command, isUserContent: true };
    },
  );

  const problemText: string | undefined = problem
    ? databaseQueryProblemText(problem, translator)
    : undefined;
  const isValkey: boolean = input.engine === "valkey";
  const takesKey: boolean =
    isValkey && communityValkeyCommandTakesKey(input.valkeyCommand);
  const problemIsKey: boolean =
    problem === "keyMissing" || problem === "keyTooLong";

  const renderResult: () => ReactElement = (): ReactElement => {
    if (failure) {
      return failure.isOff ? (
        <Alert
          type={AlertType.INFO}
          strongTitle={CommunityGovernanceCopy.queryAccessOff}
          title={failure.message}
        />
      ) : (
        <Alert
          type={AlertType.DANGER}
          strongTitle={CommunityGovernanceCopy.queryNotRun}
          title={failure.message}
        />
      );
    }

    if (!answer) {
      return <></>;
    }

    return (
      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-xs text-gray-600">
            {translator.translateTemplate(CommunityOperationsCopy.rowCount, {
              count: translator.formatNumber(answer.result.rows.length),
            })}
          </p>
          {answer.result.columns.length > 0 && !isRunning ? (
            <Button
              title={CommunityOperationsCopy.downloadCsv}
              icon={IconProp.Download}
              buttonStyle={ButtonStyleType.OUTLINE}
              dataTestId="community-query-download"
              onClick={() => {
                downloadCsvText(
                  buildCommunityQueryCsv(answer.result),
                  communityDatabaseQueryCsvFileName(
                    answer.engine,
                    answer.ranAt,
                  ),
                );
              }}
            />
          ) : (
            <></>
          )}
        </div>
        {answer.result.truncated ? (
          <Alert
            type={AlertType.WARNING}
            title={CommunityOperationsCopy.truncated}
            className="mb-3"
          />
        ) : (
          <></>
        )}
        <CommunityResultTable
          result={answer.result}
          emptyText={CommunityGovernanceCopy.queryNoRows}
        />
      </div>
    );
  };

  return (
    <div data-testid={DATABASE_QUERY_TEST_ID}>
      <Card
        title={CommunityGovernanceCopy.queryCardTitle}
        description={CommunityGovernanceCopy.queryCardDescription}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <GovernanceField
              title={CommunityGovernanceCopy.databaseLabel}
              inputId={ENGINE_INPUT_ID}
              required={true}
            >
              <Dropdown
                inputId={ENGINE_INPUT_ID}
                options={engineOptions}
                value={engineOptions.find((option: DropdownOption) => {
                  return option.value === input.engine;
                })}
                isClearable={false}
                dataTestId={ENGINE_INPUT_ID}
                onChange={(
                  value: DropdownValue | Array<DropdownValue> | null,
                ) => {
                  if (
                    typeof value === "string" &&
                    (
                      COMMUNITY_DATABASE_ENGINES as ReadonlyArray<string>
                    ).includes(value)
                  ) {
                    update({ engine: value as CommunityDatabaseEngine });
                  }
                }}
              />
            </GovernanceField>

            {isValkey ? (
              <GovernanceField
                title={CommunityGovernanceCopy.commandLabel}
                inputId={COMMAND_INPUT_ID}
                required={true}
              >
                <Dropdown
                  inputId={COMMAND_INPUT_ID}
                  options={commandOptions}
                  value={commandOptions.find((option: DropdownOption) => {
                    return option.value === input.valkeyCommand;
                  })}
                  isClearable={false}
                  error={problem === "commandMissing" ? problemText : undefined}
                  dataTestId={COMMAND_INPUT_ID}
                  onChange={(
                    value: DropdownValue | Array<DropdownValue> | null,
                  ) => {
                    update({ valkeyCommand: String(value || "") });
                  }}
                />
              </GovernanceField>
            ) : (
              <></>
            )}

            {takesKey ? (
              <GovernanceField
                title={CommunityGovernanceCopy.keyLabel}
                inputId={KEY_INPUT_ID}
                description={CommunityGovernanceCopy.keyDescription}
                required={true}
              >
                <Input
                  id={KEY_INPUT_ID}
                  value={input.valkeyKey}
                  error={problemIsKey ? problemText : undefined}
                  readsLeftToRight={true}
                  disableSpellCheck={true}
                  ariaDescribedby={governanceDescriptionId(KEY_INPUT_ID)}
                  dataTestId={KEY_INPUT_ID}
                  onChange={(value: string) => {
                    update({ valkeyKey: value });
                  }}
                  onEnterPress={run}
                />
              </GovernanceField>
            ) : (
              <></>
            )}
          </div>

          {!isValkey ? (
            <GovernanceField
              title={CommunityGovernanceCopy.statementLabel}
              inputId={STATEMENT_INPUT_ID}
              description={CommunityGovernanceCopy.statementDescription}
              required={true}
            >
              <TextArea
                id={STATEMENT_INPUT_ID}
                value={input.statement}
                error={
                  problem && !problemIsKey && problem !== "commandMissing"
                    ? problemText
                    : undefined
                }
                readsLeftToRight={true}
                disableSpellCheck={true}
                autoGrow={true}
                className="font-mono text-sm"
                ariaDescribedby={governanceDescriptionId(STATEMENT_INPUT_ID)}
                dataTestId={STATEMENT_INPUT_ID}
                onChange={(value: string) => {
                  update({ statement: value });
                }}
                onSubmitShortcut={run}
              />
            </GovernanceField>
          ) : (
            <></>
          )}

          <div className="flex justify-end">
            <Button
              title={CommunityGovernanceCopy.runReadOnlyQuery}
              icon={IconProp.Play}
              buttonStyle={ButtonStyleType.PRIMARY}
              isLoading={isRunning}
              disabled={isRunning}
              dataTestId="community-query-run"
              onClick={run}
            />
          </div>

          <div
            data-testid={DATABASE_QUERY_RESULT_TEST_ID}
            aria-busy={isRunning}
            className={isRunning && answer ? "opacity-60" : ""}
          >
            {renderResult()}
          </div>
        </div>
      </Card>
    </div>
  );
};

export default DatabaseQueryCard;
