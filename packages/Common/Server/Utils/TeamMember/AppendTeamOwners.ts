import type User from "../../../Models/DatabaseModels/User";

// Keep direct owners and their profiles first, then each new teammate once.
export default function appendTeamOwners(
  owners: Array<User>,
  teamUsers: Array<User>,
): void {
  if (teamUsers.length === 0) {
    return;
  }

  const seen: Set<string> = new Set();
  for (const owner of owners) {
    seen.add(owner.id!.toString());
  }
  for (const teamUser of teamUsers) {
    const id: string = teamUser.id!.toString();
    if (!seen.has(id)) {
      seen.add(id);
      owners.push(teamUser);
    }
  }
}
