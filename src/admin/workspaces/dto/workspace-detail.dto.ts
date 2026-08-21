export class WorkspaceTeamDto {
  id: string;
  name: string;
  teamType: string;
  createdAt: string;
  totalMembers: number;
  totalCalls: number;
}

export class WorkspaceMemberDto {
  userId: string;
  name: string;
  email: string;
  workspaceRole: string;
  joinedAt: string;
  status: string;
  totalCalls: number;
}

export class WorkspaceActivityLogDto {
  activity: string;
  timestamp: string;
}

export class WorkspaceDetailDto {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string | null;
  ownerName: string;
  ownerEmail: string;
  totalTeams: number;
  totalMembers: number;
  totalCalls: number;
  teams: WorkspaceTeamDto[];
  members: WorkspaceMemberDto[];
  activityLogs: WorkspaceActivityLogDto[];
}
