import {
  COMMUNITY_AUDIT_ROUTE,
  COMMUNITY_DATABASE_QUERY_ROUTE,
  CommunityDatabaseQueryBody,
  CommunityRolePolicyResult,
  CommunityTeamCompliance,
  communityRolePolicyApplyRoute,
  communityTeamComplianceRoute,
  parseCommunityRolePolicyResult,
  parseCommunityTeamCompliance,
} from "./CommunityGovernanceAnswer";
import {
  CommunityTableResult,
  parseCommunityTableResult,
} from "./CommunityOperationsAnswer";
import { CommunityOperationsCopy } from "./CommunityOperationsCopy";
import HTTPErrorResponse from "Common/Types/API/HTTPErrorResponse";
import HTTPResponse from "Common/Types/API/HTTPResponse";
import Route from "Common/Types/API/Route";
import URL from "Common/Types/API/URL";
import { JSONObject } from "Common/Types/JSON";
import { APP_API_URL } from "Common/UI/Config";
import API from "Common/UI/Utils/API/API";
import { translateText } from "Common/UI/Utils/TranslateTemplate";

/*
 * Health > Operations and Governance over HTTP (CommunityGovernanceAnswer),
 * with the master admin's session as every Admin Dashboard request sends
 * it. A refusal throws the response, for API.getFriendlyMessage to say and
 * isFeatureOff to recognise; an answer of another shape throws an Error
 * that says so.
 *
 * Applying a role policy is a master admin's change the server confirms
 * first (assertSessionConfirmed): API hands that refusal to the prompt the
 * Admin Dashboard mounted (ReauthenticationPrompt) and sends the request
 * again once the admin confirmed it's them. Nothing here repeats that.
 */

const operationsUrl: (route: string) => URL = (route: string): URL => {
  return URL.fromURL(APP_API_URL).addRoute(new Route(route));
};

const readData: (
  response: HTTPResponse<JSONObject> | HTTPErrorResponse,
) => JSONObject = (
  response: HTTPResponse<JSONObject> | HTTPErrorResponse,
): JSONObject => {
  if (response instanceof HTTPErrorResponse || !response.isSuccess()) {
    throw response;
  }

  return response.data as JSONObject;
};

const understood: <T>(value: T | null) => T = <T>(value: T | null): T => {
  if (value === null) {
    throw new Error(
      translateText(CommunityOperationsCopy.notUnderstood) ||
        CommunityOperationsCopy.notUnderstood,
    );
  }

  return value;
};

/*
 * A 404 from these routes is the installation saying the feature is off
 * (no credentials, no policy for this team or project) or the record is
 * not there: something to tell calmly, with the server's words, not a
 * failure in red.
 */
export const isFeatureOff: (error: unknown) => boolean = (
  error: unknown,
): boolean => {
  return error instanceof HTTPErrorResponse && error.statusCode === 404;
};

export const fetchCommunityAudit: (
  params: Record<string, string>,
) => Promise<CommunityTableResult> = async (
  params: Record<string, string>,
): Promise<CommunityTableResult> => {
  return understood(
    parseCommunityTableResult(
      readData(
        await API.get<JSONObject>({
          url: operationsUrl(COMMUNITY_AUDIT_ROUTE),
          params,
        }),
      ),
    ),
  );
};

export const fetchCommunityTeamCompliance: (
  teamId: string,
  offset: number,
) => Promise<CommunityTeamCompliance> = async (
  teamId: string,
  offset: number,
): Promise<CommunityTeamCompliance> => {
  return understood(
    parseCommunityTeamCompliance(
      readData(
        await API.get<JSONObject>({
          url: operationsUrl(communityTeamComplianceRoute(teamId)),
          params: { offset: String(offset) },
        }),
      ),
    ),
  );
};

export const applyCommunityRolePolicy: (
  projectId: string,
) => Promise<CommunityRolePolicyResult> = async (
  projectId: string,
): Promise<CommunityRolePolicyResult> => {
  return understood(
    parseCommunityRolePolicyResult(
      readData(
        await API.post<JSONObject>({
          url: operationsUrl(communityRolePolicyApplyRoute(projectId)),
          data: {},
        }),
      ),
    ),
  );
};

export const runCommunityDatabaseQuery: (
  body: CommunityDatabaseQueryBody,
) => Promise<CommunityTableResult> = async (
  body: CommunityDatabaseQueryBody,
): Promise<CommunityTableResult> => {
  return understood(
    parseCommunityTableResult(
      readData(
        await API.post<JSONObject>({
          url: operationsUrl(COMMUNITY_DATABASE_QUERY_ROUTE),
          data: body as unknown as JSONObject,
        }),
      ),
    ),
  );
};
