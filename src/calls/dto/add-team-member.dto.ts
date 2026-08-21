import { IsIn, IsOptional, IsString } from 'class-validator';

export class AddTeamMemberDto {
  @IsString()
  workspaceMemberId: string;

  @IsString()
  workspaceId: string;

  @IsOptional()
  @IsIn(['AGENT', 'TEAM_LEAD', 'QA_REVIEWER'])
  roleInTeam?: string;
}
