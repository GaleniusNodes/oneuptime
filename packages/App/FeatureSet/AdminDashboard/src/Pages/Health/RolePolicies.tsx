import PageMap from "../../Utils/PageMap";
import RouteMap from "../../Utils/RouteMap";
import HealthPage from "./HealthPage";
import {
  CommunityRolePolicyResult,
  isCommunityUuid,
} from "./CommunityGovernanceAnswer";
import {
  applyCommunityRolePolicy,
  isFeatureOff,
} from "./CommunityGovernanceApi";
import {
  CommunityGovernanceCopy,
  ROLE_POLICIES_TEST_ID,
  ROLE_POLICY_RESULT_TEST_ID,
} from "./CommunityGovernanceCopy";
import { isCommunityOperationsAvailable } from "./CommunityOperationsAvailability";
import GovernanceField, { governanceDescriptionId } from "./GovernanceField";
import OperationsUnavailable from "./OperationsUnavailable";
import Route from "Common/Types/API/Route";
import IconProp from "Common/Types/Icon/IconProp";
import Alert, { AlertType } from "Common/UI/Components/Alerts/Alert";
import Button, { ButtonStyleType } from "Common/UI/Components/Button/Button";
import Card from "Common/UI/Components/Card/Card";
import Input from "Common/UI/Components/Input/Input";
import ConfirmModal from "Common/UI/Components/Modal/ConfirmModal";
import API from "Common/UI/Utils/API/API";
import Toast from "Common/UI/Utils/Toast";
import { Translator } from "Common/UI/Utils/TranslateTemplate";
import useTranslator from "Common/UI/Utils/UseTranslator";
import React, { FunctionComponent, ReactElement, useState } from "react";

const PROJECT_ID_INPUT_ID: string = "community-role-policy-project-id";

interface ApplyFailure {
  message: string;
  isOff: boolean;
}

const ROLE_POLICY_COUNTS: ReadonlyArray<{
  key: "created" | "removed" | "unchanged";
  title: string;
}> = [
  { key: "created", title: CommunityGovernanceCopy.permissionsAdded },
  { key: "removed", title: CommunityGovernanceCopy.permissionsRemoved },
  { key: "unchanged", title: CommunityGovernanceCopy.permissionsKept },
];

const RolePoliciesConsole: FunctionComponent = (): ReactElement => {
  const translator: Translator = useTranslator();
  const [projectId, setProjectId] = useState<string>("");
  const [projectIdError, setProjectIdError] = useState<string>("");
  // The project the dialog asks about, while it is open.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [isApplying, setIsApplying] = useState<boolean>(false);
  const [result, setResult] = useState<CommunityRolePolicyResult | null>(null);
  const [failure, setFailure] = useState<ApplyFailure | null>(null);

  const askToApply: () => void = (): void => {
    const id: string = projectId.trim();

    if (!isCommunityUuid(id)) {
      setProjectIdError(
        translator.translateText(CommunityGovernanceCopy.invalidId) ||
          CommunityGovernanceCopy.invalidId,
      );
      return;
    }

    setProjectIdError("");
    setConfirming(id.toLowerCase());
  };

  /*
   * The dialog closes first: the server may then ask the admin to confirm
   * it's them, and API hands that refusal to the Admin Dashboard's own
   * prompt and sends this again once they have - never a dialog over a
   * dialog. The page's button waits on the answer.
   */
  const apply: (id: string) => Promise<void> = async (
    id: string,
  ): Promise<void> => {
    setIsApplying(true);
    setFailure(null);

    try {
      const answer: CommunityRolePolicyResult =
        await applyCommunityRolePolicy(id);
      setResult(answer);
      Toast.success(
        translator.translateText(CommunityGovernanceCopy.rolePolicyApplied) ||
          CommunityGovernanceCopy.rolePolicyApplied,
      );
    } catch (err) {
      setFailure({
        message: API.getFriendlyMessage(err),
        isOff: isFeatureOff(err),
      });
    } finally {
      setIsApplying(false);
    }
  };

  return (
    <div data-testid={ROLE_POLICIES_TEST_ID}>
      <Card
        title={CommunityGovernanceCopy.rolesCardTitle}
        description={CommunityGovernanceCopy.rolesCardDescription}
      >
        <div className="space-y-4">
          {/*
           * What applying does, said every time: a line of the card, not an
           * info banner over it (NoAlwaysOnInfoBannersGuard).
           */}
          <p className="text-sm text-gray-600">
            {translator.translateText(
              CommunityGovernanceCopy.rolesExplanation,
            ) || CommunityGovernanceCopy.rolesExplanation}
          </p>
          <div className="flex flex-col gap-4 md:flex-row md:items-end">
            <GovernanceField
              title={CommunityGovernanceCopy.projectIdLabel}
              inputId={PROJECT_ID_INPUT_ID}
              description={CommunityGovernanceCopy.projectIdDescription}
              required={true}
              className="flex-1"
            >
              <Input
                id={PROJECT_ID_INPUT_ID}
                value={projectId}
                error={projectIdError || undefined}
                readsLeftToRight={true}
                disableSpellCheck={true}
                ariaDescribedby={governanceDescriptionId(PROJECT_ID_INPUT_ID)}
                dataTestId={PROJECT_ID_INPUT_ID}
                onChange={(value: string) => {
                  setProjectId(value);
                  setProjectIdError("");
                }}
                onEnterPress={askToApply}
              />
            </GovernanceField>
            <div className={projectIdError ? "md:mb-8" : "md:mb-1"}>
              <Button
                title={CommunityGovernanceCopy.applyRolePolicy}
                icon={IconProp.Lock}
                buttonStyle={ButtonStyleType.PRIMARY}
                isLoading={isApplying}
                disabled={isApplying}
                dataTestId="community-role-policy-apply"
                onClick={askToApply}
              />
            </div>
          </div>

          {failure ? (
            failure.isOff ? (
              <Alert
                type={AlertType.INFO}
                strongTitle={CommunityGovernanceCopy.nothingToShow}
                title={failure.message}
                dataTestId="community-role-policy-off"
              />
            ) : (
              <Alert
                type={AlertType.DANGER}
                strongTitle={CommunityGovernanceCopy.rolesNotApplied}
                title={failure.message}
                dataTestId="community-role-policy-error"
              />
            )
          ) : (
            <></>
          )}
        </div>
      </Card>

      {result ? (
        <Card
          title={CommunityGovernanceCopy.rolesResultTitle}
          description={
            // The project's id, as the server wrote it.
            <span className="break-all font-mono">{result.projectId}</span>
          }
        >
          <dl
            role="status"
            data-testid={ROLE_POLICY_RESULT_TEST_ID}
            className="grid grid-cols-1 gap-4 sm:grid-cols-3"
          >
            {ROLE_POLICY_COUNTS.map(
              (count: {
                key: "created" | "removed" | "unchanged";
                title: string;
              }): ReactElement => {
                return (
                  <div
                    key={count.key}
                    className="rounded-lg border border-gray-200 p-4"
                  >
                    <dt className="text-xs text-gray-600">
                      {translator.translateText(count.title)}
                    </dt>
                    <dd className="mt-1 text-2xl font-semibold tabular-nums text-gray-900">
                      {translator.formatNumber(result[count.key])}
                    </dd>
                  </div>
                );
              },
            )}
          </dl>
        </Card>
      ) : (
        <></>
      )}

      {confirming ? (
        <ConfirmModal
          title={CommunityGovernanceCopy.applyRolePolicy}
          description={
            <span>
              {translator.translateTemplate(
                CommunityGovernanceCopy.applyConfirmDescription,
                { projectId: confirming },
              )}
            </span>
          }
          submitButtonText={CommunityGovernanceCopy.applyRolePolicy}
          submitButtonType={ButtonStyleType.PRIMARY}
          onClose={() => {
            setConfirming(null);
          }}
          onSubmit={() => {
            const id: string = confirming;
            setConfirming(null);
            void apply(id);
          }}
        />
      ) : (
        <></>
      )}
    </div>
  );
};

/*
 * OneUptime Health > Governance > Role Policies: brings one project's team
 * and API key permissions in line with the role policy a self-hosted
 * Community installation defines in its configuration
 * (POST /community-operations/roles/:projectId/apply). The page says what
 * applying does before it is pressed - it removes only permissions a
 * policy added - and asks once more in a dialog; the server may then ask
 * the admin to confirm it's them. On an Enterprise or Cloud server the
 * page says where to look instead.
 */
const HealthRolePolicies: FunctionComponent = (): ReactElement => {
  return (
    <HealthPage
      title={CommunityGovernanceCopy.rolePoliciesTitle}
      currentRoute={RouteMap[PageMap.HEALTH_ROLE_POLICIES] as Route}
    >
      {isCommunityOperationsAvailable() ? (
        <RolePoliciesConsole />
      ) : (
        <OperationsUnavailable
          description={CommunityGovernanceCopy.unavailableDescription}
        />
      )}
    </HealthPage>
  );
};

export default HealthRolePolicies;
