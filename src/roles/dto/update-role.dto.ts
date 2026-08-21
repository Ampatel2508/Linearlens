import { IsArray, IsOptional, IsString } from 'class-validator';

export class UpdateRoleDto {
  @IsString()
  workspaceId: string;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  permissions?: string[];
}
