import ObjectID from "../../../Types/ObjectID";
import {
  MAX_PRIVATE_USER_SESSION_LENGTH_IN_HOURS,
  readPrivateUserSessionLength,
} from "../../../Types/StatusPage/PrivateUserSessionLength";
import {
  getAllowedEmailDomainsProblem,
  normalizeAllowedEmailDomains,
} from "../../../Types/StatusPage/SubscriberRestrictions";
import BillingConfig from "../../BillingConfig";
import EnterpriseEdition from "../../Enterprise/EnterpriseEdition";
import {
  IsEnterpriseEditionRequested,
  OneUptimeEdition,
} from "../../EnvironmentConfig";
import { SubscriberRestrictionSettingsSql } from "./SubscriberRestrictionSql";
import { z } from "zod";

interface PagePolicy {
  maxReaderSessionHours: number | null;
  privateSubscribersOnly: boolean;
  subscriberEmailDomains: string | null;
}

const ENV_KEY: string = "ONEUPTIME_COMMUNITY_STATUS_PAGE_POLICIES";
const schema: z.ZodType<unknown> = z.record(
  z.string().refine(ObjectID.isValidUUID),
  z.strictObject({
    maxReaderSessionHours: z
      .number()
      .int()
      .min(1)
      .max(MAX_PRIVATE_USER_SESSION_LENGTH_IN_HOURS)
      .optional(),
    privateSubscribersOnly: z.boolean().optional(),
    subscriberEmailDomains: z
      .string()
      .refine((value: string): boolean => {
        return !getAllowedEmailDomainsProblem(value);
      })
      .optional(),
  }),
);

function loadPolicies(): ReadonlyMap<string, PagePolicy> {
  const policies: Map<string, PagePolicy> = new Map();
  const raw: string | undefined = process.env[ENV_KEY];

  if (
    BillingConfig.IsBillingEnabled ||
    IsEnterpriseEditionRequested ||
    OneUptimeEdition === "enterprise" ||
    !raw?.trim()
  ) {
    return policies;
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${ENV_KEY} must contain a JSON object.`);
  }

  const result: z.ZodSafeParseResult<unknown> = schema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `${ENV_KEY} expects valid page UUIDs, bounded session hours, a boolean for private subscribers, and valid email domains.`,
    );
  }

  for (const [id, entry] of Object.entries(
    result.data as Record<string, Partial<PagePolicy>>,
  )) {
    const key: string = id.toLowerCase();
    if (policies.has(key)) {
      throw new Error(`${ENV_KEY} contains duplicate page UUIDs.`);
    }

    policies.set(key, {
      maxReaderSessionHours: entry.maxReaderSessionHours ?? null,
      privateSubscribersOnly: entry.privateSubscribersOnly === true,
      subscriberEmailDomains: normalizeAllowedEmailDomains(
        entry.subscriberEmailDomains,
      ),
    });
  }

  return policies;
}

const policies: ReadonlyMap<string, PagePolicy> = loadPolicies();
const sessionHours: ReadonlyMap<string, number> = new Map(
  Array.from(policies).flatMap(
    ([id, policy]: [string, PagePolicy]): Array<[string, number]> => {
      return policy.maxReaderSessionHours === null
        ? []
        : [[id, policy.maxReaderSessionHours]];
    },
  ),
);
const serializedSessionHours: string | null =
  sessionHours.size === 0
    ? null
    : JSON.stringify(Object.fromEntries(sessionHours));
const subscriberPolicies: ReadonlyMap<string, PagePolicy> = new Map(
  Array.from(policies).filter(([, policy]: [string, PagePolicy]): boolean => {
    return (
      policy.privateSubscribersOnly || Boolean(policy.subscriberEmailDomains)
    );
  }),
);
const serializedSubscriberPolicies: string | null =
  subscriberPolicies.size === 0
    ? null
    : JSON.stringify(Object.fromEntries(subscriberPolicies));

export function getCommunityStatusPagePolicy(
  id: ObjectID | string | null | undefined,
): PagePolicy | undefined {
  return id && !EnterpriseEdition.isLoaded()
    ? policies.get(id.toString().toLowerCase())
    : undefined;
}

export function getEffectiveReaderSessionHours(
  id: ObjectID,
  stored: unknown,
): number | null {
  const pageHours: number | null = readPrivateUserSessionLength(stored);
  const communityHours: number | null =
    getCommunityStatusPagePolicy(id)?.maxReaderSessionHours ?? null;

  if (pageHours === null || communityHours === null) {
    return pageHours ?? communityHours;
  }

  return Math.min(pageHours, communityHours);
}

export function getCommunityReaderSessionHoursParameter(): string | null {
  return EnterpriseEdition.isLoaded() ? null : serializedSessionHours;
}

export function getCommunitySubscriberPoliciesParameter(): string | null {
  return EnterpriseEdition.isLoaded() ? null : serializedSubscriberPolicies;
}

export function getCommunitySubscriberPolicySql(
  parameter: string,
  statusPageId: string,
): SubscriberRestrictionSettingsSql {
  const policy: string = `(CAST(${parameter} AS jsonb) -> CAST(${statusPageId} AS text))`;
  return {
    limitSubscribersToPrivateUsers: `CAST(${policy} ->> 'privateSubscribersOnly' AS boolean)`,
    allowedSubscriberEmailDomains: `(${policy} ->> 'subscriberEmailDomains')`,
  };
}
