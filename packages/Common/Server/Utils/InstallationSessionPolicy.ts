import {
  getSessionLengthSettingProblem,
  hasSessionLimits,
  readSessionLengthSettings,
  SESSION_LENGTH_SETTING_COLUMNS,
  SessionLengths,
  SessionLengthSettingColumn,
  toSessionLengths,
} from "../../Types/UserSession/SessionLength";
import BillingConfig from "../BillingConfig";
import EnterpriseEdition from "../Enterprise/EnterpriseEdition";
import { IsEnterpriseEditionRequested } from "../EnvironmentConfig";

const ENV_KEY: string = "ONEUPTIME_COMMUNITY_SESSION_POLICY";

function readCommunitySessionPolicy(): SessionLengths | null {
  const raw: string | undefined = process.env[ENV_KEY];

  if (
    BillingConfig.IsBillingEnabled ||
    IsEnterpriseEditionRequested ||
    !raw?.trim()
  ) {
    return null;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${ENV_KEY} must contain a JSON object.`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${ENV_KEY} must contain a JSON object.`);
  }

  const settings: Partial<Record<SessionLengthSettingColumn, unknown>> = {};

  for (const [key, value] of Object.entries(parsed)) {
    const column: SessionLengthSettingColumn | undefined =
      SESSION_LENGTH_SETTING_COLUMNS.find(
        (candidate: SessionLengthSettingColumn): boolean => {
          return candidate === key;
        },
      );

    if (!column) {
      throw new Error(`${ENV_KEY} contains an unknown session setting.`);
    }

    const problem: string | null = getSessionLengthSettingProblem(
      column,
      value,
    );
    if (problem) {
      throw new Error(`${ENV_KEY}.${column}: ${problem}`);
    }

    settings[column] = value;
  }

  const lengths: SessionLengths = toSessionLengths(
    readSessionLengthSettings(settings),
  );
  return hasSessionLimits(lengths) ? lengths : null;
}

const communitySessionPolicy: SessionLengths | null =
  readCommunitySessionPolicy();

export async function getInstallationSessionLengths(): Promise<SessionLengths | null> {
  if (communitySessionPolicy && !EnterpriseEdition.isLoaded()) {
    return communitySessionPolicy;
  }

  return await EnterpriseEdition.getUserSessionLengths();
}
