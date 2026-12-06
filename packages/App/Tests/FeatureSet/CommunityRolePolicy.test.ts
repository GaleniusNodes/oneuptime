import { describe, expect, test } from "@jest/globals";
import PermissionScope from "Common/Types/Database/AccessControl/PermissionScope";
import ObjectID from "Common/Types/ObjectID";
import Permission from "Common/Types/Permission";
import { planRoleGrants } from "../../API/CommunityRolePolicy";

const target: string = ObjectID.generate().toString();
const labelA: string = ObjectID.generate().toString();
const labelB: string = ObjectID.generate().toString();

type Role = Record<string, unknown>;

function role(name: string, labelId: string): Role {
  return {
    name,
    teamIds: [target],
    permissions: [
      {
        permission: Permission.MonitorViewer,
        scope: PermissionScope.Labels,
        labelIds: [labelId],
      },
    ],
  };
}

describe("Community role policies", () => {
  test("combines the labels of multiple roles deterministically", () => {
    const roles: Array<Role> = [role("Office", labelA), role("Remote", labelB)];
    const grants: ReturnType<typeof planRoleGrants> = planRoleGrants(roles);
    expect(grants.size).toBe(1);
    expect(grants).toEqual(planRoleGrants(roles.reverse()));
    expect([...grants.values()]).toEqual([
      {
        kind: "team",
        targetId: target,
        permission: Permission.MonitorViewer,
        scope: PermissionScope.Labels,
        labelIds: [labelA, labelB].sort(),
      },
    ]);
  });

  test("rejects custom Project Owner grants and Owned API key permissions", () => {
    expect((): unknown => {
      return planRoleGrants([
        {
          name: "Custom owners",
          teamIds: [target],
          permissions: [{ permission: Permission.ProjectOwner }],
        },
      ]);
    }).toThrow("Project Owner");
    expect((): unknown => {
      return planRoleGrants([
        {
          name: "Key readers",
          apiKeyIds: [target],
          permissions: [
            {
              permission: Permission.MonitorViewer,
              scope: PermissionScope.Owned,
            },
          ],
        },
      ]);
    }).toThrow("require a team assignment");
  });

  test("validates role names and accepts explicit revocation of the full policy", () => {
    expect((): unknown => {
      return planRoleGrants([
        role(" Same  name ", labelA),
        role("same name", labelB),
      ]);
    }).toThrow("unique");
    expect(planRoleGrants([]).size).toBe(0);
  });
});
