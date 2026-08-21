import { IsArray, IsEmail, IsOptional, IsString } from 'class-validator';

export class InviteMemberDto {
  @IsString()
  name: string;

  @IsEmail()
  email: string;

  /**
   * A role key — a system role ('owner' | 'team_lead' | 'agent' | 'viewer') or a
   * custom Role.key for this workspace. Not @IsIn(): custom roles are workspace-
   * defined and can't be enumerated at the decorator level, so validity is
   * checked in the service via PermissionsService.resolveRole.
   */
  @IsOptional()
  @IsString()
  role?: string;

  @IsString()
  workspaceId: string;

  @IsOptional()
  @IsString()
  teamId?: string;

  /** Per-member permission overrides layered on top of the role, applied once the invite is accepted. */
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  grantedPermissions?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  revokedPermissions?: string[];
}
