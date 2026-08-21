import { IsString } from 'class-validator';

export class RoleQueryDto {
  @IsString()
  workspaceId: string;
}
