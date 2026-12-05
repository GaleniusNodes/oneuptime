import { validateFormIpAllowlist } from "../../Types/Form/FormIpAllowlist";
import IP from "../../Types/IP/IP";
import ObjectID from "../../Types/ObjectID";
import IpCanonicalUtil from "../../Utils/IpCanonicalUtil";
import BillingConfig from "../BillingConfig";
import EnterpriseEdition from "../Enterprise/EnterpriseEdition";
import { IsEnterpriseEditionRequested } from "../EnvironmentConfig";

export enum PublicResource {
  StatusPage = "statusPages",
  Dashboard = "dashboards",
  Form = "forms",
}

const ENV_KEY: string = "ONEUPTIME_COMMUNITY_IP_ALLOWLISTS";
const LINE_BREAK: RegExp = /[\r\n]/;
type Allowlists = Map<PublicResource, Map<string, Array<string>>>;

function readObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(
      `${ENV_KEY} expects an object keyed by resource type and ID.`,
    );
  }

  return value as Record<string, unknown>;
}

function readAllowlists(): Allowlists {
  const policies: Allowlists = new Map();
  const raw: string | undefined = process.env[ENV_KEY];

  if (
    BillingConfig.IsBillingEnabled ||
    IsEnterpriseEditionRequested ||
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

  for (const [kind, value] of Object.entries(readObject(parsed))) {
    const resource: PublicResource | undefined = Object.values(
      PublicResource,
    ).find((candidate: PublicResource): boolean => {
      return candidate === kind;
    });

    if (!resource) {
      throw new Error(
        `${ENV_KEY} resource types are statusPages, dashboards and forms.`,
      );
    }

    const entries: Map<string, Array<string>> = new Map();
    for (const [id, list] of Object.entries(readObject(value))) {
      if (!ObjectID.isValidUUID(id) || entries.has(id.toLowerCase())) {
        throw new Error(`${ENV_KEY} requires unique resource UUIDs per type.`);
      }

      if (
        !Array.isArray(list) ||
        list.length === 0 ||
        !list.every((entry: unknown): entry is string => {
          return (
            typeof entry === "string" &&
            entry.trim().length > 0 &&
            !LINE_BREAK.test(entry)
          );
        }) ||
        validateFormIpAllowlist(list.join("\n"))
      ) {
        throw new Error(
          `${ENV_KEY} requires a nonempty array of IP addresses or IPv4 CIDR ranges per resource.`,
        );
      }

      entries.set(
        id.toLowerCase(),
        list.map((entry: string): string => {
          const address: string = entry.trim();
          return IP.isIP(address)
            ? IpCanonicalUtil.canonicalize(address)
            : address;
        }),
      );
    }

    policies.set(resource, entries);
  }

  return policies;
}

const policies: Allowlists = readAllowlists();

function getAllowlist(
  resource: PublicResource,
  id: ObjectID | null | undefined,
): Array<string> | undefined {
  if (policies.size === 0 || !id || EnterpriseEdition.isLoaded()) {
    return undefined;
  }

  return policies.get(resource)?.get(id.toString().toLowerCase());
}

export function hasCommunityIpAllowlistsForResource(
  resource: PublicResource,
): boolean {
  return Boolean(policies.get(resource)?.size) && !EnterpriseEdition.isLoaded();
}

export function hasCommunityIpAllowlist(
  resource: PublicResource,
  id: ObjectID | null | undefined,
): boolean {
  return Boolean(getAllowlist(resource, id));
}

export function isAllowedByCommunityIpAllowlist(
  resource: PublicResource,
  id: ObjectID | null | undefined,
  clientIp: string | undefined | (() => string | undefined),
): boolean {
  const whitelist: Array<string> | undefined = getAllowlist(resource, id);

  if (!whitelist) {
    return true;
  }

  const address: string | undefined =
    typeof clientIp === "function" ? clientIp() : clientIp;

  if (!address || !IP.isIP(address)) {
    return false;
  }

  return IP.isInWhitelist({
    ip:
      IpCanonicalUtil.getIpv4OfMappedAddress(address) ||
      IpCanonicalUtil.canonicalize(address),
    whitelist,
  });
}
