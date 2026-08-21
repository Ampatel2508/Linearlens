export class UserWorkspaceDto {
  workspaceId: string;
  workspaceName: string;
  workspaceStatus: string;
  joinedAt: string;
  workspaceRole: string;
  teamName: string | null;
  totalCalls: number;
}

export class ActivityLogDto {
  activity: string;
  timestamp: string;
}

export class UserDetailDto {
  id: string;
  name: string;
  email: string;
  role: string;
  status: 'active' | 'suspended';
  createdAt: string;
  lastLoginAt: string | null;
  isEmailVerified: boolean;
  workspaces: UserWorkspaceDto[];
  activityLogs: ActivityLogDto[];
}
