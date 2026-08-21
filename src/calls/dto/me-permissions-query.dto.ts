import { IsString } from 'class-validator';

export class MePermissionsQueryDto {
  @IsString()
  workspaceId: string;
}
