import { randomBytes, randomUUID } from "node:crypto";
import { Connection } from "./Config";
import {
  emailOf,
  MAX_GROUP_MEMBERS,
  ScimProblem,
  UserResourceData,
} from "./Protocol";
import StatusPage from "Common/Models/DatabaseModels/StatusPage";
import StatusPagePrivateUser from "Common/Models/DatabaseModels/StatusPagePrivateUser";
import Team from "Common/Models/DatabaseModels/Team";
import TeamMember from "Common/Models/DatabaseModels/TeamMember";
import User from "Common/Models/DatabaseModels/User";
import {
  CommunityScimResource,
  getCommunityScimRepository,
} from "Common/Server/Infrastructure/Postgres/CommunityScimResource";
import PostgresAppInstance from "Common/Server/Infrastructure/PostgresDatabase";
import Semaphore, {
  SemaphoreMutex,
} from "Common/Server/Infrastructure/Semaphore";
import ProjectService from "Common/Server/Services/ProjectService";
import StatusPagePrivateUserService from "Common/Server/Services/StatusPagePrivateUserService";
import StatusPageService from "Common/Server/Services/StatusPageService";
import TeamMemberService from "Common/Server/Services/TeamMemberService";
import TeamService from "Common/Server/Services/TeamService";
import UserService from "Common/Server/Services/UserService";
import DatabaseCommonInteractionProps from "Common/Types/BaseDatabase/DatabaseCommonInteractionProps";
import Email from "Common/Types/Email";
import HashedString from "Common/Types/HashedString";
import Name from "Common/Types/Name";
import ObjectID from "Common/Types/ObjectID";

export type ScimKind = "User" | "Group";
const root: DatabaseCommonInteractionProps = { isRoot: true };

export default class Directory {
  public readonly scope: string;
  private readonly store: ReturnType<typeof getCommunityScimRepository>;

  public constructor(
    name: string,
    private readonly connection: Connection,
  ) {
    const target: string =
      connection.kind === "project"
        ? connection.projectId
        : connection.statusPageId;
    this.scope = `${name}:${target}`;
    const database: ReturnType<typeof PostgresAppInstance.getDataSource> =
      PostgresAppInstance.getDataSource();
    if (!database?.isInitialized) {
      throw new ScimProblem(503, "The provisioning database is unavailable.");
    }

    this.store = getCommunityScimRepository(database);
  }

  public async validateTarget(): Promise<void> {
    if (this.connection.kind === "project") {
      const projectId: ObjectID = new ObjectID(this.connection.projectId);
      const project: Awaited<ReturnType<typeof ProjectService.findOneById>> =
        await ProjectService.findOneById({
          id: projectId,
          select: { _id: true, isBlocked: true },
          props: root,
        });
      if (!project?.id || project.isBlocked) {
        throw new ScimProblem(404, "The provisioning project is unavailable.");
      }
      return;
    }

    await this.getStatusPage();
  }

  private async getStatusPage(): Promise<StatusPage> {
    if (this.connection.kind !== "status-page") {
      throw new ScimProblem(
        404,
        "This connection does not manage a status page.",
      );
    }

    const page: StatusPage | null = await StatusPageService.findOneById({
      id: new ObjectID(this.connection.statusPageId),
      select: {
        _id: true,
        projectId: true,
        isPublicStatusPage: true,
        isArchived: true,
      },
      props: root,
    });
    if (
      !page?.id ||
      !page.projectId ||
      page.isPublicStatusPage !== false ||
      page.isArchived
    ) {
      throw new ScimProblem(404, "The private status page is unavailable.");
    }

    return page;
  }

  public async serial<T>(
    work: (checkLock: () => void) => Promise<T>,
  ): Promise<T> {
    let mutex: SemaphoreMutex;
    try {
      mutex = await Semaphore.lock({
        namespace: "community-scim",
        key: this.scope,
        lockTimeout: 30000,
        acquireTimeout: 5000,
        refreshInterval: 3000,
        onLockLost: (): void => {},
      });
    } catch {
      throw new ScimProblem(503, "Provisioning is busy. Retry this request.");
    }

    const assertLock: () => void = (): void => {
      if (!mutex.isAcquired) {
        throw new ScimProblem(
          503,
          "Provisioning coordination was interrupted. Retry this request.",
        );
      }
    };
    try {
      assertLock();
      return await work(assertLock);
    } finally {
      if (mutex.isAcquired) {
        await Semaphore.release(mutex);
      }
    }
  }

  public async read(
    kind: ScimKind,
    id: string,
  ): Promise<CommunityScimResource> {
    if (!ObjectID.isValidUUID(id)) {
      throw new ScimProblem(404, "The resource was not found.");
    }

    const resource: CommunityScimResource | null = await this.store.findOneBy({
      id,
      kind,
      connection: this.scope,
    });
    if (!resource) {
      throw new ScimProblem(404, "The resource was not found.");
    }
    return resource;
  }

  public async list(
    kind: ScimKind,
    startIndex: number,
    count: number,
    filter: { attribute: string; value: string } | null,
  ): Promise<{ rows: Array<CommunityScimResource>; total: number }> {
    const query: ReturnType<Directory["store"]["createQueryBuilder"]> =
      this.store
        .createQueryBuilder("resource")
        .where("resource.connection = :connection", { connection: this.scope })
        .andWhere("resource.kind = :kind", { kind });

    if (filter?.attribute === "externalid") {
      query.andWhere("resource.externalId = :value", { value: filter.value });
    } else if (filter?.attribute === "emails.value") {
      query.andWhere(
        "resource.attributes -> 'emails' -> 0 ->> 'value' = :value",
        { value: filter.value.toLowerCase() },
      );
    } else if (filter) {
      query.andWhere("resource.name = :value", {
        value: filter.value.toLowerCase(),
      });
    }

    const total: number = await query.getCount();
    const rows: Array<CommunityScimResource> =
      count > 0
        ? await query
            .orderBy("resource.id", "ASC")
            .offset(startIndex - 1)
            .limit(count)
            .getMany()
        : [];
    return { rows, total };
  }

  public async create(
    kind: ScimKind,
    data: UserResourceData,
    checkLock: () => void,
  ): Promise<CommunityScimResource> {
    const existing: CommunityScimResource | null = await this.store.findOneBy({
      connection: this.scope,
      kind,
      name: data.name,
    });

    if (existing) {
      if (existing.externalId !== data.externalId) {
        throw new ScimProblem(
          409,
          "A resource with that name already exists.",
          "uniqueness",
        );
      }

      return await this.save(existing, data, checkLock);
    }

    const resource: CommunityScimResource = this.store.create({
      connection: this.scope,
      kind,
      id: randomUUID(),
      subjectId: null,
    });

    return await this.save(resource, data, checkLock);
  }

  public async save(
    resource: CommunityScimResource,
    data: UserResourceData,
    checkLock: () => void,
  ): Promise<CommunityScimResource> {
    if (
      resource.kind === "User" &&
      resource.createdAt &&
      emailOf(resource) !==
        emailOf({ ...resource, attributes: data.attributes })
    ) {
      throw new ScimProblem(
        400,
        "The provisioned account's email is immutable. Create a new user to replace it.",
        "mutability",
      );
    }

    let members: Array<CommunityScimResource> = [];
    if (resource.kind === "Group") {
      const teamId: string = await this.mapGroup(
        String(data.attributes["displayName"]),
      );
      if (resource.subjectId && resource.subjectId !== teamId) {
        throw new ScimProblem(
          400,
          "An existing group cannot be moved to another team.",
          "mutability",
        );
      }
      resource.subjectId = teamId;
      members = await this.resolveMembers(
        data.attributes["members"] as Array<string>,
      );
    }

    checkLock();
    const saved: CommunityScimResource = await this.store.save({
      ...resource,
      name: data.name,
      externalId: data.externalId,
      attributes: data.attributes,
    });

    if (saved.kind === "Group") {
      await this.applyGroup(saved, members, checkLock);
    } else if (this.connection.kind === "status-page") {
      await this.applyReader(saved, checkLock);
    } else {
      await this.applyProjectUser(saved, checkLock);
    }

    return saved;
  }

  public async remove(
    resource: CommunityScimResource,
    checkLock: () => void,
  ): Promise<void> {
    if (resource.kind === "Group") {
      await this.applyGroup(resource, [], checkLock);
    } else if (this.connection.kind === "status-page") {
      await this.applyReader(
        { ...resource, attributes: { ...resource.attributes, active: false } },
        checkLock,
      );
    } else {
      await this.applyProjectUser(
        { ...resource, attributes: { ...resource.attributes, active: false } },
        checkLock,
      );
      const groups: Array<CommunityScimResource> = await this.groupsOf(
        resource.id,
      );
      for (const group of groups) {
        checkLock();
        const members: Array<string> = (
          group.attributes["members"] as Array<string>
        ).filter((id: string): boolean => {
          return id !== resource.id;
        });
        await this.store.save({
          ...group,
          attributes: { ...group.attributes, members },
        });
      }
    }

    checkLock();
    await this.store.delete({ connection: this.scope, id: resource.id });
  }

  private configuredGroupTeam(displayName: string): string | undefined {
    return this.connection.kind === "project" &&
      Object.prototype.hasOwnProperty.call(
        this.connection.groups || {},
        displayName,
      )
      ? this.connection.groups?.[displayName]
      : undefined;
  }

  private async mapGroup(displayName: string): Promise<string> {
    const teamId: string | undefined = this.configuredGroupTeam(displayName);
    if (!teamId) {
      throw new ScimProblem(
        400,
        "This group has no configured project team.",
        "invalidValue",
      );
    }

    await this.getTeam(teamId);
    return teamId;
  }

  private async getTeam(teamId: string): Promise<Team> {
    if (this.connection.kind !== "project") {
      throw new ScimProblem(
        404,
        "This connection does not manage project teams.",
      );
    }
    const team: Team | null = await TeamService.findOneBy({
      query: {
        _id: new ObjectID(teamId),
        projectId: new ObjectID(this.connection.projectId),
      },
      select: { _id: true },
      props: root,
    });
    if (!team?.id) {
      throw new ScimProblem(409, "A configured project team is unavailable.");
    }
    return team;
  }

  private async resolveMembers(
    ids: Array<string>,
  ): Promise<Array<CommunityScimResource>> {
    if (ids.length > MAX_GROUP_MEMBERS) {
      throw new ScimProblem(
        400,
        "The group membership limit was exceeded.",
        "invalidValue",
      );
    }

    const members: Array<CommunityScimResource> =
      ids.length > 0
        ? await this.store
            .createQueryBuilder("resource")
            .where("resource.connection = :connection", {
              connection: this.scope,
            })
            .andWhere("resource.kind = 'User'")
            .andWhere("resource.id IN (:...ids)", { ids })
            .getMany()
        : [];
    if (members.length !== ids.length) {
      throw new ScimProblem(
        400,
        "A group member is outside this provisioning connection.",
        "invalidValue",
      );
    }
    return members;
  }

  private async groupsOf(
    userId: string,
  ): Promise<Array<CommunityScimResource>> {
    return await this.store
      .createQueryBuilder("resource")
      .where("resource.connection = :connection AND resource.kind = 'Group'", {
        connection: this.scope,
      })
      .andWhere("resource.attributes -> 'members' ? :userId", { userId })
      .getMany();
  }

  private async applyReader(
    user: CommunityScimResource,
    checkLock: () => void,
  ): Promise<void> {
    const page: StatusPage = await this.getStatusPage();
    if (user.attributes["active"] === false) {
      if (user.subjectId) {
        checkLock();
        await StatusPagePrivateUserService.deleteBy({
          limit: 1,
          skip: 0,
          query: {
            _id: new ObjectID(user.subjectId),
            statusPageId: page.id!,
            projectId: page.projectId!,
          },
          props: root,
        });
        user.subjectId = null;
        checkLock();
        await this.store.save(user);
      }
      return;
    }

    const previous: StatusPagePrivateUser | null = user.subjectId
      ? await this.store.manager.getRepository(StatusPagePrivateUser).findOne({
          where: {
            _id: user.subjectId,
            statusPageId: page.id!.toString(),
            projectId: page.projectId!.toString(),
          },
          select: { _id: true, deletedAt: true },
          withDeleted: true,
        })
      : null;
    if (previous && !previous.deletedAt) {
      return;
    }
    if (!user.subjectId || previous?.deletedAt) {
      user.subjectId = randomUUID();
      checkLock();
      await this.store.save(user);
    }

    const reader: StatusPagePrivateUser = new StatusPagePrivateUser();
    reader.id = new ObjectID(user.subjectId);
    reader.statusPageId = page.id!;
    reader.projectId = page.projectId!;
    reader.email = new Email(emailOf(user));
    reader.password = new HashedString(
      `S1!a${randomBytes(32).toString("base64url")}`,
    );
    checkLock();
    await StatusPagePrivateUserService.create({ data: reader, props: root });
  }

  private async applyProjectUser(
    user: CommunityScimResource,
    checkLock: () => void,
  ): Promise<void> {
    if (this.connection.kind !== "project") {
      return;
    }

    if (user.attributes["active"] === false) {
      for (const grant of await this.grantsForUser(user.id)) {
        await this.removeGrant(grant, checkLock);
      }
      return;
    }

    const email: Email = new Email(emailOf(user));
    let account: User | null = await UserService.findByEmail(email, root);
    if (user.subjectId && account?.id?.toString() !== user.subjectId) {
      throw new ScimProblem(
        409,
        "The provisioned email has a different account.",
      );
    }

    if (!account?.id) {
      checkLock();
      account = await UserService.createByEmail({
        email,
        name:
          typeof user.attributes["displayName"] === "string"
            ? new Name(user.attributes["displayName"])
            : undefined,
        generateRandomPassword: true,
        props: root,
      });
    }
    if (
      !account.id ||
      (user.subjectId && user.subjectId !== account.id.toString())
    ) {
      throw new ScimProblem(
        409,
        "The provisioned email has a different account.",
      );
    }

    if (!user.subjectId) {
      user.subjectId = account.id.toString();
      checkLock();
      await this.store.save(user);
    }
    const teams: Set<string> = new Set([this.connection.membersTeamId]);
    for (const group of await this.groupsOf(user.id)) {
      if (
        group.subjectId &&
        this.configuredGroupTeam(String(group.attributes["displayName"])) ===
          group.subjectId
      ) {
        teams.add(group.subjectId);
      }
    }
    for (const grant of await this.grantsForUser(user.id)) {
      if (!teams.has(String(grant.attributes["teamId"]))) {
        await this.removeGrant(grant, checkLock);
      }
    }
    for (const teamId of teams) {
      await this.ensureGrant(user, teamId, checkLock);
    }
  }

  private async applyGroup(
    group: CommunityScimResource,
    members: Array<CommunityScimResource>,
    checkLock: () => void,
  ): Promise<void> {
    if (
      !group.subjectId ||
      this.connection.kind !== "project" ||
      group.subjectId === this.connection.membersTeamId
    ) {
      return;
    }
    const desired: Set<string> = new Set(
      members
        .filter((member: CommunityScimResource): boolean => {
          return member.attributes["active"] === true;
        })
        .map((member: CommunityScimResource): string => {
          return member.id;
        }),
    );
    const grants: Array<CommunityScimResource> = await this.store
      .createQueryBuilder("grant")
      .where("grant.connection = :connection AND grant.kind = 'Grant'", {
        connection: this.scope,
      })
      .andWhere("grant.attributes ->> 'teamId' = :teamId", {
        teamId: group.subjectId,
      })
      .getMany();

    for (const grant of grants) {
      if (!desired.has(String(grant.attributes["userId"]))) {
        await this.removeGrant(grant, checkLock);
      }
    }
    for (const member of members) {
      if (desired.has(member.id) && member.subjectId) {
        await this.ensureGrant(member, group.subjectId, checkLock);
      }
    }
  }

  private async grantsForUser(
    id: string,
  ): Promise<Array<CommunityScimResource>> {
    return await this.store
      .createQueryBuilder("grant")
      .where("grant.connection = :connection AND grant.kind = 'Grant'", {
        connection: this.scope,
      })
      .andWhere("grant.attributes ->> 'userId' = :userId", { userId: id })
      .getMany();
  }

  private async ensureGrant(
    user: CommunityScimResource,
    teamId: string,
    checkLock: () => void,
  ): Promise<void> {
    if (this.connection.kind !== "project" || !user.subjectId) {
      return;
    }

    await this.getTeam(teamId);
    const projectId: ObjectID = new ObjectID(this.connection.projectId);
    const team: ObjectID = new ObjectID(teamId);
    const accountId: ObjectID = new ObjectID(user.subjectId);
    const existing: TeamMember | null = await TeamMemberService.findOneBy({
      query: { projectId, teamId: team, userId: accountId },
      select: { _id: true, hasAcceptedInvitation: true },
      props: root,
    });

    const grantName: string = `${user.id}:${teamId}`;
    let grant: CommunityScimResource | null = await this.store.findOneBy({
      connection: this.scope,
      kind: "Grant",
      name: grantName,
    });
    if (existing?.id) {
      if (!existing.hasAcceptedInvitation) {
        throw new ScimProblem(
          409,
          "An existing team invitation needs to be accepted or removed before provisioning.",
        );
      }
      if (grant && existing.id.toString() !== grant.subjectId) {
        checkLock();
        await this.store.delete({ connection: this.scope, id: grant.id });
      }
      return;
    }

    if (!grant) {
      checkLock();
      grant = await this.store.save(
        this.store.create({
          connection: this.scope,
          id: randomUUID(),
          kind: "Grant",
          name: grantName,
          externalId: null,
          subjectId: randomUUID(),
          attributes: {
            userId: user.id,
            teamId,
            accountId: accountId.toString(),
          },
        }),
      );
    }

    const previous: TeamMember | null = await this.store.manager
      .getRepository(TeamMember)
      .findOne({
        where: { _id: grant.subjectId! },
        select: { _id: true, deletedAt: true },
        withDeleted: true,
      });
    if (previous?.deletedAt) {
      grant.subjectId = randomUUID();
      checkLock();
      await this.store.save(grant);
    }

    const membership: TeamMember = new TeamMember();
    membership.id = new ObjectID(grant.subjectId!);
    membership.projectId = projectId;
    membership.teamId = team;
    membership.userId = accountId;
    membership.hasAcceptedInvitation = true;
    checkLock();
    await TeamMemberService.create({ data: membership, props: root });
  }

  private async removeGrant(
    grant: CommunityScimResource,
    checkLock: () => void,
  ): Promise<void> {
    if (this.connection.kind !== "project" || !grant.subjectId) {
      return;
    }

    checkLock();
    await TeamMemberService.deleteBy({
      limit: 1,
      skip: 0,
      query: {
        _id: new ObjectID(grant.subjectId),
        projectId: new ObjectID(this.connection.projectId),
        teamId: new ObjectID(String(grant.attributes["teamId"])),
        userId: new ObjectID(String(grant.attributes["accountId"])),
      },
      props: root,
    });

    checkLock();
    await this.store.delete({ connection: this.scope, id: grant.id });
  }
}
