import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import ApiKey from "Common/Models/DatabaseModels/ApiKey";
import Team from "Common/Models/DatabaseModels/Team";
import ApiKeyPermission from "Common/Models/DatabaseModels/ApiKeyPermission";
import Label from "Common/Models/DatabaseModels/Label";
import TeamPermission from "Common/Models/DatabaseModels/TeamPermission";
import {
  CommunityRoleGrant,
  getCommunityRoleGrants,
} from "Common/Server/Infrastructure/Postgres/CommunityRoleGrant";
import PostgresAppInstance from "Common/Server/Infrastructure/PostgresDatabase";
import Semaphore, {
  SemaphoreMutex,
} from "Common/Server/Infrastructure/Semaphore";
import ApiKeyPermissionService from "Common/Server/Services/ApiKeyPermissionService";
import ApiKeyService from "Common/Server/Services/ApiKeyService";
import LabelService from "Common/Server/Services/LabelService";
import TeamPermissionService from "Common/Server/Services/TeamPermissionService";
import TeamService from "Common/Server/Services/TeamService";
import QueryHelper from "Common/Server/Types/Database/QueryHelper";
import DatabaseCommonInteractionProps from "Common/Types/BaseDatabase/DatabaseCommonInteractionProps";
import PermissionScope from "Common/Types/Database/AccessControl/PermissionScope";
import BadDataException from "Common/Types/Exception/BadDataException";
import NotFoundException from "Common/Types/Exception/NotFoundException";
import { JSONObject } from "Common/Types/JSON";
import ObjectID from "Common/Types/ObjectID";
import Permission from "Common/Types/Permission";
import {
  getBuiltInRoleNamed,
  getCustomRoleNameKey,
  getCustomRolePermissionProblem,
} from "Common/Types/Team/CustomRole";

const ENV: string = "ONEUPTIME_COMMUNITY_ROLE_POLICY";
const uuid: z.ZodString = z.string().refine((value: string): boolean => {
  return ObjectID.isValidUUID(value) && value === value.toLowerCase();
});
// eslint-disable-next-line @typescript-eslint/typedef -- The schema supplies the inferred grant type.
const permission = z.strictObject({
  permission: z.enum(Permission),
  scope: z.enum(PermissionScope).default(PermissionScope.All),
  labelIds: z.array(uuid).max(40).default([]),
});
// eslint-disable-next-line @typescript-eslint/typedef -- Zod infers the defaults in each role.
const projectPolicy = z
  .array(
    z.strictObject({
      name: z.string().trim().min(1).max(100),
      teamIds: z.array(uuid).max(100).default([]),
      apiKeyIds: z.array(uuid).max(100).default([]),
      permissions: z.array(permission).min(1).max(150),
    }),
  )
  .max(75);
const config: z.ZodType<Record<string, ProjectPolicy>> = z.record(
  uuid,
  projectPolicy,
);

type ProjectPolicy = z.infer<typeof projectPolicy>;
type PermissionSpec = z.infer<typeof permission>;
interface Grant extends PermissionSpec {
  kind: CommunityRoleGrant["kind"];
  targetId: string;
}

const root: DatabaseCommonInteractionProps = { isRoot: true };

function scopeForTarget(grant: Grant): PermissionScope {
  return grant.kind === "team"
    ? grant.scope
    : grant.labelIds.length > 0
      ? PermissionScope.Labels
      : PermissionScope.All;
}

export function planRoleGrants(input: unknown): Map<string, Grant> {
  const parsed: z.ZodSafeParseResult<ProjectPolicy> =
    projectPolicy.safeParse(input);
  if (!parsed.success) {
    throw new BadDataException("The project role policy is invalid.");
  }
  const byTarget: Map<string, Grant> = new Map();
  const names: Set<string> = new Set();
  for (const role of parsed.data) {
    const name: string = getCustomRoleNameKey(role.name);
    if (names.has(name) || getBuiltInRoleNamed(role.name)) {
      throw new BadDataException("Choose a unique custom role name.");
    }
    names.add(name);
    const targets: Array<Pick<Grant, "kind" | "targetId">> = [
      ...role.teamIds.map((targetId: string) => {
        return {
          kind: "team" as const,
          targetId,
        };
      }),
      ...role.apiKeyIds.map((targetId: string) => {
        return {
          kind: "apiKey" as const,
          targetId,
        };
      }),
    ];
    for (const spec of role.permissions) {
      const problem: string | null = getCustomRolePermissionProblem(spec);
      if (problem) {
        throw new BadDataException(problem);
      }
      for (const target of targets) {
        if (target.kind === "apiKey" && spec.scope === PermissionScope.Owned) {
          throw new BadDataException(
            "Owned permissions require a team assignment.",
          );
        }
        const key: string = JSON.stringify([
          target.kind,
          target.targetId,
          spec.permission,
        ]);
        const previous: Grant | undefined = byTarget.get(key);
        let grant: Grant = {
          ...spec,
          ...target,
          labelIds: Array.from(new Set(spec.labelIds)).sort(),
        };
        if (previous?.scope === PermissionScope.All) {
          continue;
        }
        if (previous && grant.scope !== PermissionScope.All) {
          if (previous.scope !== grant.scope) {
            throw new BadDataException(
              "A permission cannot combine Owned and Labels for the same target.",
            );
          }
          grant = {
            ...grant,
            labelIds: Array.from(
              new Set([...previous.labelIds, ...grant.labelIds]),
            ).sort(),
          };
        }
        byTarget.set(key, grant);
      }
    }
  }
  if (byTarget.size > 2000) {
    throw new BadDataException(
      "A project role policy can manage up to 2,000 grants.",
    );
  }
  return new Map(
    Array.from(byTarget.values()).map((grant: Grant): [string, Grant] => {
      return [
        createHash("sha256")
          .update(
            JSON.stringify([
              grant.kind,
              grant.targetId,
              grant.permission,
              grant.scope,
              grant.labelIds,
            ]),
          )
          .digest("hex"),
        grant,
      ];
    }),
  );
}

function readRoleGrants(projectId: string): Map<string, Grant> {
  const env: string | undefined = process.env[ENV];
  if (!env) {
    throw new NotFoundException("Community role policies are disabled.");
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(env);
  } catch {
    throw new BadDataException("The Community role policy is not valid JSON.");
  }
  const policy: z.ZodSafeParseResult<Record<string, ProjectPolicy>> =
    config.safeParse(decoded);
  if (!policy.success) {
    throw new BadDataException("The Community role policy is invalid.");
  }
  const roles: ProjectPolicy | undefined = policy.data[projectId];
  if (!roles) {
    throw new NotFoundException("There is no role policy for this project.");
  }
  return planRoleGrants(roles);
}

async function existingPermission(
  projectId: ObjectID,
  grant: Grant,
): Promise<TeamPermission | ApiKeyPermission | null> {
  const query: {
    projectId: ObjectID;
    permission: Permission;
    isBlockPermission: boolean;
  } = {
    projectId,
    permission: grant.permission,
    isBlockPermission: false,
  };
  const targetId: ObjectID = new ObjectID(grant.targetId);
  if (grant.kind === "team") {
    return await TeamPermissionService.findOneBy({
      query: {
        ...query,
        teamId: targetId,
        teamCustomRoleId: QueryHelper.isNull(),
      },
      select: { _id: true, scope: true, labels: { _id: true } },
      props: root,
    });
  }
  return await ApiKeyPermissionService.findOneBy({
    query: {
      ...query,
      apiKeyId: targetId,
      apiKeyCustomRoleId: QueryHelper.isNull(),
    },
    select: { _id: true, labels: { _id: true } },
    props: root,
  });
}

function matches(
  existing: TeamPermission | ApiKeyPermission,
  grant: Grant,
): boolean {
  const labels: Array<string> = (existing.labels || [])
    .map((label: Label): string => {
      return label.id?.toString() || "";
    })
    .sort();
  const fallback: PermissionScope = labels.length
    ? PermissionScope.Labels
    : PermissionScope.All;
  const scope: PermissionScope =
    (existing instanceof TeamPermission && existing.scope) || fallback;
  return (
    scopeForTarget(grant) === scope &&
    labels.join(",") === grant.labelIds.join(",")
  );
}

async function validateTargets(
  projectId: ObjectID,
  grants: Iterable<Grant>,
): Promise<void> {
  const validated: Set<string> = new Set();
  for (const grant of grants) {
    const targetKey: string = grant.kind + grant.targetId;
    if (!validated.has(targetKey)) {
      const targetId: ObjectID = new ObjectID(grant.targetId);
      const target: Team | ApiKey | null =
        grant.kind === "team"
          ? await TeamService.findOneBy({
              query: { _id: targetId, projectId, isPermissionsEditable: true },
              select: { _id: true },
              props: root,
            })
          : await ApiKeyService.findOneBy({
              query: { _id: targetId, projectId },
              select: { _id: true },
              props: root,
            });
      if (!target) {
        throw new BadDataException(
          "A role assignment target is unavailable or outside this project.",
        );
      }
      validated.add(targetKey);
    }
    for (const labelId of grant.labelIds) {
      if (validated.has(labelId)) {
        continue;
      }
      const label: Label | null = await LabelService.findOneBy({
        query: { _id: new ObjectID(labelId), projectId },
        select: { _id: true },
        props: root,
      });
      if (!label) {
        throw new BadDataException(
          "A role label is unavailable or outside this project.",
        );
      }
      validated.add(labelId);
    }
  }
}

async function createPermission(
  projectId: ObjectID,
  rowId: string,
  grant: Grant,
  props: DatabaseCommonInteractionProps,
): Promise<void> {
  const common: Pick<
    TeamPermission,
    "id" | "projectId" | "permission" | "isBlockPermission" | "labels"
  > = {
    id: new ObjectID(rowId),
    projectId,
    permission: grant.permission,
    isBlockPermission: false,
    labels: grant.labelIds.map((id: string): Label => {
      return Object.assign(new Label(), { id: new ObjectID(id) });
    }),
  };
  if (grant.kind === "team") {
    const row: TeamPermission = Object.assign(new TeamPermission(), common, {
      teamId: new ObjectID(grant.targetId),
      scope: grant.scope,
    });
    await TeamPermissionService.create({ data: row, props });
  } else {
    const row: ApiKeyPermission = Object.assign(
      new ApiKeyPermission(),
      common,
      { apiKeyId: new ObjectID(grant.targetId) },
    );
    await ApiKeyPermissionService.create({ data: row, props });
  }
}

async function removePermission(
  projectId: ObjectID,
  grant: CommunityRoleGrant,
  props: DatabaseCommonInteractionProps,
): Promise<void> {
  const query: {
    _id: ObjectID;
    projectId: ObjectID;
    isBlockPermission: boolean;
  } = {
    _id: new ObjectID(grant.rowId),
    projectId,
    isBlockPermission: false,
  };
  const id: ObjectID = new ObjectID(grant.targetId);
  const window: {
    limit: number;
    skip: number;
    props: DatabaseCommonInteractionProps;
  } = { limit: 1, skip: 0, props };
  if (grant.kind === "team") {
    await TeamPermissionService.deleteBy({
      ...window,
      query: { ...query, teamId: id },
    });
  } else {
    await ApiKeyPermissionService.deleteBy({
      ...window,
      query: { ...query, apiKeyId: id },
    });
  }
}

export async function applyRolePolicy(
  projectId: ObjectID,
  userId: ObjectID,
): Promise<JSONObject> {
  const scope: string = projectId.toString();
  const desired: Map<string, Grant> = readRoleGrants(scope);
  const database: ReturnType<typeof PostgresAppInstance.getDataSource> =
    PostgresAppInstance.getDataSource();
  if (!database?.isInitialized) {
    throw new BadDataException("The role policy database is unavailable.");
  }
  const ledger: ReturnType<typeof getCommunityRoleGrants> =
    getCommunityRoleGrants(database);
  const props: DatabaseCommonInteractionProps = {
    isRoot: true,
    tenantId: projectId,
    userId,
  };
  const mutex: SemaphoreMutex = await Semaphore.lock({
    namespace: "community-role-policy",
    key: scope,
    lockTimeout: 30000,
    acquireTimeout: 5000,
    refreshInterval: 3000,
    onLockLost: (): void => {},
  });
  const checkLock: () => void = (): void => {
    if (!mutex.isAcquired) {
      throw new BadDataException(
        "Role policy coordination was interrupted. Retry the request.",
      );
    }
  };
  try {
    await validateTargets(projectId, desired.values());
    const managed: Map<string, CommunityRoleGrant> = new Map(
      (await ledger.findBy({ projectId: scope })).map(
        (entry: CommunityRoleGrant): [string, CommunityRoleGrant] => {
          return [entry.key, entry];
        },
      ),
    );
    const managedIds: Set<string> = new Set(
      Array.from(managed.values(), (entry: CommunityRoleGrant): string => {
        return entry.rowId;
      }),
    );
    const alreadyPresent: Set<string> = new Set();
    for (const [key, grant] of desired) {
      const row: TeamPermission | ApiKeyPermission | null =
        await existingPermission(projectId, grant);
      if (!row?.id) {
        continue;
      }
      if (managedIds.has(row.id.toString())) {
        if (
          managed.get(key)?.rowId === row.id.toString() &&
          matches(row, grant)
        ) {
          alreadyPresent.add(key);
        }
      } else {
        if (!matches(row, grant)) {
          throw new BadDataException(
            "A manual permission conflicts with the role policy.",
          );
        }
        alreadyPresent.add(key);
      }
    }
    let removed: number = 0;
    let created: number = 0;
    for (const [key, grant] of managed) {
      if (alreadyPresent.has(key)) {
        continue;
      }
      checkLock();
      await removePermission(projectId, grant, props);
      checkLock();
      await ledger.delete({ projectId: scope, key });
      removed++;
    }
    for (const [key, grant] of desired) {
      if (alreadyPresent.has(key)) {
        continue;
      }
      const rowId: string = randomUUID();
      checkLock();
      await ledger.insert({
        key,
        kind: grant.kind,
        targetId: grant.targetId,
        projectId: scope,
        rowId,
      });
      checkLock();
      await createPermission(projectId, rowId, grant, props);
      created++;
    }
    return {
      projectId: scope,
      created,
      removed,
      unchanged: alreadyPresent.size,
    };
  } finally {
    if (mutex.isAcquired) {
      await Semaphore.release(mutex);
    }
  }
}
