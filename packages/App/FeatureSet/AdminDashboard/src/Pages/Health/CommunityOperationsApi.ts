import {
  COMMUNITY_OPERATIONS_HEALTH_ROUTE,
  COMMUNITY_OPERATIONS_QUERY_ROUTE,
  CommunityOperationsHealth,
  CommunityQueryResult,
  parseCommunityOperationsHealth,
  parseCommunityQueryResult,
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
 * OneUptime Health > Operations over HTTP (CommunityOperationsAnswer): the
 * App API's community-operations routes, with the master admin's session
 * as every Admin Dashboard request sends it (API adds the headers). A
 * refusal throws the response, for API.getFriendlyMessage to say; an
 * answer of another shape throws an Error that says so.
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

const notUnderstood: () => Error = (): Error => {
  return new Error(
    translateText(CommunityOperationsCopy.notUnderstood) ||
      CommunityOperationsCopy.notUnderstood,
  );
};

export const fetchCommunityOperationsHealth: () => Promise<CommunityOperationsHealth> =
  async (): Promise<CommunityOperationsHealth> => {
    const health: CommunityOperationsHealth | null =
      parseCommunityOperationsHealth(
        readData(
          await API.get<JSONObject>({
            url: operationsUrl(COMMUNITY_OPERATIONS_HEALTH_ROUTE),
          }),
        ),
      );

    if (!health) {
      throw notUnderstood();
    }

    return health;
  };

// Runs one of the diagnostics the server listed, by its id and nothing else.
export const runCommunityDiagnosticQuery: (
  id: string,
) => Promise<CommunityQueryResult> = async (
  id: string,
): Promise<CommunityQueryResult> => {
  const result: CommunityQueryResult | null = parseCommunityQueryResult(
    readData(
      await API.post<JSONObject>({
        url: operationsUrl(COMMUNITY_OPERATIONS_QUERY_ROUTE),
        data: { id },
      }),
    ),
  );

  if (!result) {
    throw notUnderstood();
  }

  return result;
};
