import { IsIn, IsOptional, IsString } from 'class-validator';

export class CreateRoleDto {
  @IsString()
  workspaceId: string;

  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  description?: string;

  /** The system role this custom role is cloned from — seeds its starting permission set. */
  @IsIn(['team_lead', 'agent', 'viewer'])
  baseRoleKey: string;
}
