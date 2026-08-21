import { IsArray, IsOptional, IsString } from 'class-validator';

export class UpdateMemberRoleDto {
  @IsString()
  workspaceId: string;

  /** A role key — a system role or a custom Role.key for this workspace. */
  @IsString()
  role: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  grantedPermissions?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  revokedPermissions?: string[];
}
