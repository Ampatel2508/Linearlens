import { IsIn, IsOptional, IsString } from 'class-validator';

export class UpdateTeamDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  color?: string;

  @IsOptional()
  @IsIn(['SALES', 'SUPPORT', 'COLLECTIONS', 'QA', 'CUSTOM'])
  teamType?: string;

  @IsOptional()
  @IsString()
  defaultLanguage?: string;

  @IsString()
  workspaceId: string;
}
